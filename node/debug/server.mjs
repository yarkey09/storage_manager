import http from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createDefaultRegistry } from '../index.js';
import { BaiduProvider, MemoryConfigStore } from '../baidu/provider/index.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const STATIC_ROOT = import.meta.dirname;
const RUNTIME_ROOT = await mkdtemp(join(tmpdir(), 'cubby-node-debug-'));
const INBOX_ROOT = join(RUNTIME_ROOT, 'inbox');
const ARCHIVE_ROOT = join(RUNTIME_ROOT, 'archive');
const MAX_JSON_BYTES = 1024 * 1024;

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

class HttpError extends Error {
  constructor(message, status = 400, code = 'REQUEST_FAILED', details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

await Promise.all([
  mkdir(join(INBOX_ROOT, '2026-11-30'), { recursive: true, mode: 0o700 }),
  mkdir(join(ARCHIVE_ROOT, '照片', '2026'), { recursive: true, mode: 0o700 }),
]);

async function seed(path, content) {
  try {
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

await Promise.all([
  seed(join(INBOX_ROOT, '2026-11-30', 'IMG_4281.jpg'), 'cubby node demo image\n'),
  seed(join(INBOX_ROOT, '2026-11-30', 'VID_0921.mov'), 'cubby node demo video\n'),
  seed(join(ARCHIVE_ROOT, '照片', '2026', '已归档样例.jpg'), 'cubby node demo archive\n'),
]);

const registry = createDefaultRegistry();
const nodes = new Map([
  ['inbox-debug', registry.create({
    id: 'inbox-debug',
    type: 'folder',
    name: '本地 Inbox',
    role: 'source',
    config: { root: INBOX_ROOT },
  })],
  ['archive-debug', registry.create({
    id: 'archive-debug',
    type: 'folder',
    name: '归档文件夹',
    role: 'both',
    config: { root: ARCHIVE_ROOT },
  })],
  ['baidu-debug', registry.create({
    id: 'baidu-debug',
    type: 'baidu',
    name: '百度网盘冷备',
    role: 'sink',
    config: {},
  }, {
    provider: new BaiduProvider({ store: new MemoryConfigStore() }),
  })],
]);

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) {
      throw new HttpError('请求内容过大', 413, 'BODY_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError('请求不是有效 JSON', 400, 'INVALID_JSON');
  }
}

function getNode(rawId) {
  let id;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    throw new HttpError('节点 ID 编码无效', 400, 'INVALID_NODE_ID');
  }
  const node = nodes.get(id);
  if (!node) throw new HttpError('节点不存在', 404, 'IO_NODE_NOT_FOUND');
  return node;
}

function getBaiduNode(rawId) {
  const node = getNode(rawId);
  if (node.type !== 'baidu') {
    throw new HttpError('该操作仅支持百度网盘节点', 409, 'IO_NODE_TYPE_MISMATCH');
  }
  return node;
}

function operationError(error) {
  if (error instanceof HttpError) return error;
  const providerCode = error.details?.providerCode || error.code;
  const conflictCodes = new Set([
    'IO_NODE_NOT_READY',
    'BAIDU_NOT_AUTHORIZED',
    'BAIDU_NOT_CONFIGURED',
  ]);
  return new HttpError(
    error.message || '节点操作失败',
    conflictCodes.has(providerCode) ? 409 : 400,
    error.code || 'IO_NODE_ERROR',
    {
      nodeId: error.nodeId || null,
      operation: error.operation || null,
      providerCode: error.details?.providerCode || null,
    },
  );
}

async function listNodes(res) {
  const result = await Promise.all([...nodes.values()].map(async (node) => {
    try {
      return await node.status();
    } catch (error) {
      return {
        ...node.descriptor(),
        state: 'error',
        error: error.message,
        errorCode: error.code || 'IO_NODE_ERROR',
      };
    }
  }));
  sendJson(res, 200, {
    registryTypes: registry.types(),
    policy: { mode: 'append', duplicate: 'skip', overwrite: false, delete: false },
    nodes: result,
  });
}

async function testBaidu(node, res) {
  const status = await node.status();
  if (status.state !== 'ready') {
    throw new HttpError('百度网盘节点尚未完成配置和授权', 409, 'IO_NODE_NOT_READY', {
      nodeId: node.id,
      state: status.state,
    });
  }
  const [quota, listing] = await Promise.all([node.quota(), node.list(status.root)]);
  sendJson(res, 200, {
    ok: true,
    checkedAt: new Date().toISOString(),
    status,
    quota,
    root: listing.path || status.root,
    rootEntryCount: listing.entries?.length || 0,
    hasMore: Boolean(listing.hasMore),
  });
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  if (req.method === 'GET' && route === '/api/io-nodes/baidu/callback') {
    const node = getBaiduNode('baidu-debug');
    try {
      await node.completeAuth(url.searchParams.get('code'), url.searchParams.get('state'));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('百度网盘目录授权已完成，可以关闭此页面。');
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(String(error.message || '授权失败'));
    }
    return;
  }
  if (req.method === 'GET' && route === '/api/io-nodes') {
    await listNodes(res);
    return;
  }

  const match = route.match(
    /^\/api\/io-nodes\/([^/]+)\/(status|list|mkdir|configure|begin-auth|complete-auth|disconnect|quota|test)$/,
  );
  if (!match) throw new HttpError('接口不存在', 404, 'NOT_FOUND');
  const [, rawId, operation] = match;

  try {
    const node = ['configure', 'begin-auth', 'complete-auth', 'disconnect', 'quota', 'test']
      .includes(operation)
      ? getBaiduNode(rawId)
      : getNode(rawId);

    if (req.method === 'GET' && operation === 'status') {
      sendJson(res, 200, await node.status());
      return;
    }
    if (req.method === 'GET' && operation === 'list') {
      const result = await node.list(url.searchParams.get('path') || undefined);
      sendJson(res, 200, Array.isArray(result)
        ? { path: url.searchParams.get('path') || '', entries: result }
        : result);
      return;
    }
    if (req.method === 'POST' && operation === 'mkdir') {
      const input = await readJson(req);
      sendJson(res, 200, await node.mkdir(input.parent || undefined, input.name));
      return;
    }
    if (req.method === 'POST' && operation === 'configure') {
      const input = await readJson(req);
      await node.configure({
        appKey: input.appKey,
        secretKey: input.secretKey,
        redirectUri: input.redirectUri,
      });
      sendJson(res, 200, await node.status());
      return;
    }
    if (req.method === 'POST' && operation === 'begin-auth') {
      sendJson(res, 200, await node.beginAuth());
      return;
    }
    if (req.method === 'POST' && operation === 'complete-auth') {
      const input = await readJson(req);
      await node.completeAuth(input.code, input.state);
      sendJson(res, 200, await node.status());
      return;
    }
    if (req.method === 'POST' && operation === 'disconnect') {
      await node.disconnect();
      sendJson(res, 200, await node.status());
      return;
    }
    if (req.method === 'GET' && operation === 'quota') {
      sendJson(res, 200, await node.quota());
      return;
    }
    if (req.method === 'POST' && operation === 'test') {
      await testBaidu(node, res);
      return;
    }
    throw new HttpError('请求方法不支持', 405, 'METHOD_NOT_ALLOWED');
  } catch (error) {
    throw operationError(error);
  }
}

async function serveStatic(req, res, url) {
  if (url.pathname === '/' || url.pathname === '/io-node-debug') {
    res.writeHead(302, { Location: '/io-node-debug/', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const prefix = '/io-node-debug/';
  if (!url.pathname.startsWith(prefix)) {
    throw new HttpError('页面不存在', 404, 'NOT_FOUND');
  }
  const requested = url.pathname === prefix
    ? 'index.html'
    : decodeURIComponent(url.pathname.slice(prefix.length));
  const filePath = resolve(STATIC_ROOT, requested);
  if (filePath !== STATIC_ROOT && !filePath.startsWith(`${STATIC_ROOT}${sep}`)) {
    throw new HttpError('路径无效', 403, 'INVALID_PATH');
  }
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) throw new HttpError('文件不存在', 404, 'NOT_FOUND');
  res.writeHead(200, {
    'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await pipeline(createReadStream(filePath), res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
    else throw new HttpError('请求方法不支持', 405, 'METHOD_NOT_ALLOWED');
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    sendJson(res, status, {
      error: error.code || 'INTERNAL_ERROR',
      message: status === 500 ? '节点调试服务发生内部错误' : error.message,
      details: error instanceof HttpError ? error.details : undefined,
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Cubby node demo: http://${HOST}:${PORT}/io-node-debug/`);
});
