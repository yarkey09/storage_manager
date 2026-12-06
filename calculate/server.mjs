import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  CalculateRepository,
  CalculateService,
  GRAPH_ERROR_CODES,
  GraphError,
} from './index.js';
import { selectFolder } from './system/folder-picker.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4190);
const DATABASE_FILE = resolve(
  process.env.CALCULATE_DATABASE || fileURLToPath(new URL('./.data/calculate.sqlite', import.meta.url)),
);
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MEDIA_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
};

const repository = await CalculateRepository.open(DATABASE_FILE);
const service = new CalculateService(repository);

class HttpError extends Error {
  constructor(message, status = 400, code = 'REQUEST_FAILED', details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function sendHtml(res, status, title, message) {
  const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
  const payload = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(title)}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f5f2;color:#20231f;font:16px system-ui}
main{max-width:520px;padding:32px;border:1px solid #d9ddd5;background:#fff}h1{font-size:22px;margin:0 0 12px}p{line-height:1.6;margin:0}
</style></head><body><main><h1>${escape(title)}</h1><p>${escape(message)}</p></main></body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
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
    if (size > MAX_BODY_BYTES) {
      throw new HttpError('请求内容过大', 413, 'BODY_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError('请求不是有效 JSON', 400, 'INVALID_JSON');
  }
}

function decodeId(value, label = '资源 ID') {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(`${label} 编码无效`, 400, 'INVALID_RESOURCE_ID');
  }
}

async function sendMedia(req, res, media) {
  const info = await stat(media.path);
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = info.size - 1;
  let status = 200;
  if (range) {
    start = range[1] ? Number(range[1]) : 0;
    end = range[2] ? Number(range[2]) : end;
    if (
      !Number.isSafeInteger(start)
      || !Number.isSafeInteger(end)
      || start < 0
      || end < start
      || start >= info.size
    ) {
      res.writeHead(416, {
        'Content-Range': `bytes */${info.size}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    end = Math.min(end, info.size - 1);
    status = 206;
  }
  const headers = {
    'Content-Type': MEDIA_MIME[media.extension || extname(media.path).toLowerCase()]
      || 'application/octet-stream',
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await pipeline(createReadStream(media.path, { start, end }), res);
}

function graphErrorStatus(error) {
  if (
    error.code === GRAPH_ERROR_CODES.NODE_NOT_FOUND
    || error.code === GRAPH_ERROR_CODES.EDGE_NOT_FOUND
    || error.code === GRAPH_ERROR_CODES.MEDIA_TAG_NOT_FOUND
  ) return 404;
  if (
    error.code === GRAPH_ERROR_CODES.NODE_EXISTS
    || error.code === GRAPH_ERROR_CODES.EDGE_EXISTS
    || error.code === GRAPH_ERROR_CODES.NODE_IN_USE
    || error.code === GRAPH_ERROR_CODES.ROLE_MISMATCH
    || error.code === GRAPH_ERROR_CODES.CYCLE_DETECTED
    || error.code === GRAPH_ERROR_CODES.MEDIA_TAG_EXISTS
  ) return 409;
  return 400;
}

async function handleGraph(req, res, url) {
  const route = url.pathname;
  if (req.method === 'GET' && route === '/api/graph') {
    sendJson(res, 200, service.snapshot());
    return;
  }
  if (req.method === 'GET' && route === '/api/graph/topology') {
    sendJson(res, 200, {
      revision: service.graph.revision,
      order: service.graph.topologicalOrder(),
    });
    return;
  }
  if (req.method === 'PUT' && route === '/api/graph') {
    sendJson(res, 200, service.replaceGraph(await readJson(req)));
    return;
  }
  if (req.method === 'DELETE' && route === '/api/graph') {
    sendJson(res, 200, service.clearGraph());
    return;
  }
  if (req.method === 'POST' && route === '/api/graph/nodes') {
    throw new HttpError(
      '请通过 POST /api/nodes 创建并验证节点',
      405,
      'MANAGED_NODE_CREATION_REQUIRED',
    );
  }
  if (req.method === 'POST' && route === '/api/graph/edges') {
    const input = await readJson(req);
    const edge = service.mutateGraph((graph) => graph.addEdge(input));
    sendJson(res, 201, { edge, task: repository.getSyncTaskForEdge(edge.id), revision: service.graph.revision });
    return;
  }

  const nodeMatch = route.match(/^\/api\/graph\/nodes\/([^/]+)$/);
  if (nodeMatch) {
    const nodeId = decodeId(nodeMatch[1], '节点 ID');
    if (req.method === 'GET') {
      sendJson(res, 200, service.graph.getNode(nodeId));
      return;
    }
    if (req.method === 'PATCH') {
      const input = await readJson(req);
      const node = service.updateNode(nodeId, input);
      sendJson(res, 200, { node, revision: service.graph.revision });
      return;
    }
    if (req.method === 'DELETE') {
      const result = service.mutateGraph((graph) => graph.removeNode(nodeId, {
        cascade: url.searchParams.get('cascade') === 'true',
      }));
      sendJson(res, 200, { ...result, revision: service.graph.revision });
      return;
    }
  }

  const edgeMatch = route.match(/^\/api\/graph\/edges\/([^/]+)$/);
  if (edgeMatch) {
    const edgeId = decodeId(edgeMatch[1], '连线 ID');
    if (req.method === 'GET') {
      sendJson(res, 200, service.graph.getEdge(edgeId));
      return;
    }
    if (req.method === 'PATCH') {
      const input = await readJson(req);
      const edge = service.mutateGraph((graph) => graph.updateEdge(edgeId, input));
      sendJson(res, 200, { edge, revision: service.graph.revision });
      return;
    }
    if (req.method === 'DELETE') {
      const edge = service.mutateGraph((graph) => graph.removeEdge(edgeId));
      sendJson(res, 200, { edge, revision: service.graph.revision });
      return;
    }
  }
  throw new HttpError('接口不存在', 404, 'NOT_FOUND');
}

async function handleNodes(req, res, url) {
  if (req.method === 'POST' && url.pathname === '/api/nodes/baidu-auth-url') {
    throw new HttpError(
      '旧授权接口已停用，请使用 /api/baidu/connections',
      410,
      'BAIDU_AUTH_FLOW_REPLACED',
    );
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/nodes') {
    const input = await readJson(req);
    const result = await service.createManagedNode(input.node, input.config);
    sendJson(res, 201, { ...result, revision: service.graph.revision });
    return;
  }
  const match = url.pathname.match(/^\/api\/nodes\/([^/]+)\/(config|status|content|thumbnail|database|publish-index|media-analysis|scan)$/);
  if (!match) throw new HttpError('接口不存在', 404, 'NOT_FOUND');
  const nodeId = decodeId(match[1], '节点 ID');
  const operation = match[2];
  if (operation === 'config' && req.method === 'GET') {
    const config = service.getNodeConfig(nodeId);
    sendJson(res, 200, {
      configured: Boolean(Object.keys(config).length),
      connectionId: config.connectionId || null,
      root: config.root || config.rootPath || null,
    });
    return;
  }
  if (operation === 'config' && req.method === 'PUT') {
    sendJson(res, 200, await service.configureNode(nodeId, await readJson(req)));
    return;
  }
  if (operation === 'status' && req.method === 'GET') {
    sendJson(res, 200, await service.nodeStatus(nodeId));
    return;
  }
  if (operation === 'content' && req.method === 'GET') {
    sendJson(res, 200, await service.listNodeContent(nodeId, url.searchParams.get('path')));
    return;
  }
  if (operation === 'thumbnail' && req.method === 'GET') {
    const key = url.searchParams.get('key');
    const remote = key ? await service.loadBaiduThumbnail(nodeId, key) : null;
    const bytes = key ? remote?.bytes : await service.prepareLocalThumbnail(nodeId, url.searchParams.get('path'));
    if (!bytes) throw new HttpError('缩略图不可用', 404, 'THUMBNAIL_UNAVAILABLE');
    res.writeHead(200, {
      'Content-Type': remote?.type || 'image/jpeg',
      'Content-Length': bytes.length,
      'Cache-Control': remote ? 'private, max-age=300' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
    return;
  }
  if (operation === 'database' && req.method === 'GET') {
    sendJson(res, 200, await service.loadNodeDatabase(nodeId));
    return;
  }
  if (operation === 'database' && req.method === 'PUT') {
    sendJson(res, 200, await service.updateNodeDatabase(nodeId));
    return;
  }
  if (operation === 'publish-index' && req.method === 'POST') {
    sendJson(res, 200, await service.publishNodeIndex(nodeId));
    return;
  }
  if (operation === 'media-analysis' && req.method === 'GET') {
    sendJson(res, 200, { analyses: {
      image: service.getMediaAnalysisStatus(nodeId, 'image'),
      video: service.getMediaAnalysisStatus(nodeId, 'video'),
    } });
    return;
  }
  if (operation === 'media-analysis' && req.method === 'POST') {
    const options = await readJson(req);
    sendJson(res, 202, { analysis: await service.startMediaAnalysis(nodeId, {
      mediaType: options?.mediaType,
      retry: options?.retry === true,
    }) });
    return;
  }
  if (operation === 'scan' && req.method === 'POST') {
    const files = await service.scanNode(nodeId);
    sendJson(res, 200, { nodeId, count: files.length, files });
    return;
  }
  throw new HttpError('请求方法或节点类型不支持', 405, 'METHOD_NOT_ALLOWED');
}

async function handleBaidu(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/baidu/config') {
    sendJson(res, 200, service.baiduAuthorizationStatus());
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/baidu/oauth/callback') {
    try {
      const connection = await service.completeBaiduAuthorization({
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
        error: url.searchParams.get('error'),
        errno: url.searchParams.get('errno'),
      });
      sendHtml(
        res,
        200,
        '百度网盘授权完成',
        `已获得 ${connection.authorizedPaths.length} 个目录的访问权限。可以关闭此页面并返回 Cubby（影格）。`,
      );
    } catch (error) {
      sendHtml(res, 400, '百度网盘授权未完成', error.message || '授权回调处理失败');
    }
    return;
  }
  if (url.pathname === '/api/baidu/connections') {
    if (req.method === 'GET') {
      sendJson(res, 200, { connections: service.listBaiduConnections() });
      return;
    }
    if (req.method === 'POST') {
      sendJson(res, 201, await service.beginBaiduAuthorization(await readJson(req)));
      return;
    }
  }
  const match = url.pathname.match(/^\/api\/baidu\/connections\/([^/]+)(?:\/(begin-auth))?$/);
  if (!match) throw new HttpError('接口不存在', 404, 'NOT_FOUND');
  const connectionId = decodeId(match[1], '百度授权连接 ID');
  if (match[2] === 'begin-auth' && req.method === 'POST') {
    sendJson(res, 200, await service.restartBaiduAuthorization(connectionId));
    return;
  }
  if (!match[2] && req.method === 'GET') {
    sendJson(res, 200, service.getBaiduConnection(connectionId));
    return;
  }
  if (!match[2] && req.method === 'DELETE') {
    service.deleteBaiduConnection(connectionId);
    sendJson(res, 200, { deleted: true, id: connectionId });
    return;
  }
  throw new HttpError('请求方法不支持', 405, 'METHOD_NOT_ALLOWED');
}

async function handleDomain(req, res, url) {
  if (url.pathname === '/api/media/tags') {
    if (req.method === 'GET') {
      sendJson(res, 200, await service.listMediaTags(url.searchParams.get('refresh') === 'true'));
      return;
    }
    const action = { POST: 'create', PATCH: 'rename', DELETE: 'delete' }[req.method];
    if (!action) throw new HttpError('请求方法不支持', 405, 'METHOD_NOT_ALLOWED');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      throw new HttpError('请求须使用 JSON', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    const { name, newName } = await readJson(req) || {};
    sendJson(res, action === 'create' ? 201 : 200, await service.editMediaTags(action, name, newName));
    return;
  }
  if (url.pathname === '/api/catalog' && req.method === 'GET') {
    const mediaType = url.searchParams.get('mediaType');
    if (mediaType && !['image', 'video', 'other'].includes(mediaType)) {
      throw new HttpError('文件类型无效', 400, 'INVALID_CATALOG_FILTER');
    }
    sendJson(res, 200, await service.browseCatalog({
      nodeId: url.searchParams.get('nodeId'),
      mediaType,
      limit: Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get('limit')) || 40))),
      offset: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0))),
      refresh: url.searchParams.get('refresh') === 'true',
    }));
    return;
  }
  if (url.pathname === '/api/catalog/search' && req.method === 'POST') {
    const { query, nodeId = null, mediaType = null } = await readJson(req) || {};
    if (typeof query !== 'string' || !query.trim() || query.length > 120 || query.includes('\0')
      || (nodeId !== null && typeof nodeId !== 'string') || ![null, 'image', 'video'].includes(mediaType)) {
      throw new HttpError('请输入 1–120 字的查询，并选择有效的文件类型', 400, 'INVALID_CATALOG_QUERY');
    }
    sendJson(res, 200, await service.searchCatalog({ query: query.trim(), nodeId, mediaType, limit: 60 }));
    return;
  }
  const catalogThumbnail = url.pathname.match(/^\/api\/catalog\/files\/([^/]+)\/thumbnail$/);
  if (catalogThumbnail && req.method === 'GET') {
    const image = await service.catalogThumbnail(decodeId(catalogThumbnail[1], '文件 ID'));
    if (!image) throw new HttpError('缩略图不可用', 404, 'THUMBNAIL_UNAVAILABLE');
    res.writeHead(200, {
      'Content-Type': image.type,
      'Content-Length': image.bytes.length,
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(image.bytes);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/system/select-folder') {
    try {
      sendJson(res, 200, await selectFolder());
    } catch (error) {
      throw new HttpError(
        error.message,
        error.code === 'FOLDER_SELECTION_CANCELLED' ? 409 : 500,
        error.code || 'FOLDER_SELECTION_FAILED',
      );
    }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/files') {
    sendJson(res, 200, {
      files: service.listFiles({
        nodeId: url.searchParams.get('nodeId'),
        kind: url.searchParams.get('kind'),
        mediaType: url.searchParams.get('mediaType'),
      }),
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/duplicates') {
    sendJson(res, 200, { groups: service.listDuplicates() });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/duplicates/refresh') {
    sendJson(res, 200, { groups: service.refreshDuplicates() });
    return;
  }
  if (url.pathname === '/api/sync-tasks') {
    if (req.method === 'GET') {
      sendJson(res, 200, { tasks: service.listSyncTasks({ state: url.searchParams.get('state') }) });
      return;
    }
    if (req.method === 'POST') {
      sendJson(res, 201, service.createSyncTask(await readJson(req)));
      return;
    }
  }
  const taskMatch = url.pathname.match(/^\/api\/sync-tasks\/([^/]+)$/);
  if (taskMatch && req.method === 'PATCH') {
    const task = service.updateSyncTask(decodeId(taskMatch[1]), await readJson(req));
    if (!task) throw new HttpError('同步任务不存在', 404, 'SYNC_TASK_NOT_FOUND');
    sendJson(res, 200, task);
    return;
  }
  if (url.pathname === '/api/media/index' && req.method === 'POST') {
    sendJson(res, 200, await service.saveAndPersistMediaAnalysis(await readJson(req)));
    return;
  }
  const mediaContentMatch = url.pathname.match(/^\/api\/media\/files\/([^/]+)\/content$/);
  if (mediaContentMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const fileId = decodeId(mediaContentMatch[1], '媒体文件 ID');
    await sendMedia(req, res, await service.prepareMediaContent(fileId));
    return;
  }
  if (url.pathname === '/api/media/search' && req.method === 'POST') {
    const input = await readJson(req);
    if (!input.modelId || (!input.vector && !input.text)) {
      throw new HttpError('modelId 以及 vector 或 text 必填', 400, 'INVALID_MEDIA_QUERY');
    }
    sendJson(res, 200, { results: service.searchMedia(input) });
    return;
  }
  throw new HttpError('接口不存在', 404, 'NOT_FOUND');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    if (req.method === 'GET' && url.pathname === '/') {
      sendJson(res, 200, {
        service: 'cubby-calculate',
        state: 'ready',
        database: DATABASE_FILE,
        graphRevision: service.graph.revision,
        responsibilities: ['node-management', 'file-inventory', 'sync-tasks', 'duplicates', 'media-search', 'media-tags'],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'cubby-calculate',
        revision: service.graph.revision,
      });
      return;
    }
    if (url.pathname === '/api/graph' || url.pathname.startsWith('/api/graph/')) {
      await handleGraph(req, res, url);
      return;
    }
    if (url.pathname === '/api/baidu' || url.pathname.startsWith('/api/baidu/')) {
      await handleBaidu(req, res, url);
      return;
    }
    if (url.pathname === '/api/nodes' || url.pathname.startsWith('/api/nodes/')) {
      await handleNodes(req, res, url);
      return;
    }
    await handleDomain(req, res, url);
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    const status = error.code === 'CLIP_QUERY_UNAVAILABLE' ? 503 : error instanceof GraphError
      ? graphErrorStatus(error)
      : error instanceof HttpError
        ? error.status
          : error.code === 'INVALID_MEDIA_ANALYSIS'
            ? 400
        : error.code === 'IO_NODE_NOT_FOUND'
          ? 404
          : 500;
    if (status === 500) console.error(error);
    sendJson(res, status, {
      error: error.code || 'INTERNAL_ERROR',
      message: status === 500 ? '计算服务发生内部错误' : error.message,
      details: error.details || undefined,
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Cubby calculate service: http://${HOST}:${PORT}/`);
  console.log(`State database: ${DATABASE_FILE}`);
});

function shutdown() {
  server.close(() => {
    repository.close();
    process.exit(0);
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
