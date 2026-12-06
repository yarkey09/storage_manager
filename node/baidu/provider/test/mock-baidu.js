import http from 'node:http';

const APP_ROOT = '/apps/demo';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * 本地假百度服务：只监听 127.0.0.1，验证 OAuth、目录、分片上传、秒传、校验与下载。
 * 测试通过 state 控制故障注入与远端哈希，不会访问真实网络。
 */
export async function startMockBaidu() {
  const state = {
    appRoot: APP_ROOT,
    dirs: new Set(),
    files: new Map(),
    calls: [],
    failures: [],
    businessErrors: [],
    rapid: false,
    remoteMd5: null,
    remoteSize: null,
    fileContent: null,
    oauthError: false,
    invalidToken: false,
    tokenSeq: 0,
    nextFsId: 1000,
    lastAccessToken: null,
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const query = Object.fromEntries(url.searchParams.entries());
      state.calls.push({ method: req.method, path: url.pathname, query });

      const failure = state.failures.find(
        (item) => item.remaining > 0 && item.path === url.pathname && (!item.method || item.method === req.method),
      );
      if (failure) {
        failure.remaining -= 1;
        if (failure.remaining <= 0) state.failures.splice(state.failures.indexOf(failure), 1);
        return sendJson(res, failure.status, failure.body || { error: 'upstream_unavailable' });
      }
      const business = state.businessErrors.find(
        (item) => item.remaining > 0 && item.path === url.pathname && (!item.method || item.method === req.method),
      );
      if (business) {
        business.remaining -= 1;
        if (business.remaining <= 0) state.businessErrors.splice(state.businessErrors.indexOf(business), 1);
        return sendJson(res, business.status || 200, business.data);
      }

      if (url.pathname === '/xpan/oauth/get') {
        if (state.oauthError) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'authorization code expired' });
        }
        const grantType = url.searchParams.get('method');
        const accessToken =
          grantType === 'refresh_token'
            ? `access-refreshed-${++state.tokenSeq}`
            : `access-${++state.tokenSeq}`;
        state.lastAccessToken = accessToken;
        state.dirs.add(state.appRoot);
        return sendJson(res, 200, {
          errno: 0,
          data: {
            access_token: accessToken,
            refresh_token: `refresh-${state.tokenSeq}`,
            expires_in: 3600,
            scope: 'nd_open_read,nd_open_write',
            authorized_paths: [state.appRoot],
          },
        });
      }

      const isApi = url.pathname.startsWith('/rest/') || url.pathname === '/api/quota';
      if (isApi) {
        const token = url.searchParams.get('access_token') || '';
        if (state.invalidToken || !token.startsWith('access-')) {
          return sendJson(res, 200, { errno: 110, errmsg: 'access token invalid or expired' });
        }
      }

      if (url.pathname === '/rest/2.0/xpan/nas') {
        return sendJson(res, 200, { errno: 0, baidu_name: 'lab-user', vip_type: 2 });
      }
      if (url.pathname === '/api/quota') {
        return sendJson(res, 200, { errno: 0, quota: 1_000_000, used: 250_000, free: 750_000 });
      }

      if (url.pathname === '/rest/2.0/xpan/file') {
        const method = url.searchParams.get('method') || query.method;
        if (req.method === 'GET' && method === 'list') {
          const dir = url.searchParams.get('dir');
          if (!state.dirs.has(dir)) return sendJson(res, 200, { errno: -9, errmsg: 'file does not exist' });
          const list = [];
          for (const [path, file] of state.files) {
            if (path.slice(0, path.lastIndexOf('/')) === dir) {
              list.push({
                fs_id: Number(file.fsId),
                path,
                server_filename: path.slice(path.lastIndexOf('/') + 1),
                size: file.size,
                md5: file.md5,
                isdir: 0,
              });
            }
          }
          for (const path of state.dirs) {
            if (path !== dir && path.slice(0, path.lastIndexOf('/')) === dir) {
              list.push({
                fs_id: 0,
                path,
                server_filename: path.slice(path.lastIndexOf('/') + 1),
                size: 0,
                isdir: 1,
              });
            }
          }
          return sendJson(res, 200, { errno: 0, list, has_more: 0 });
        }
        if (req.method === 'POST' && method === 'create') {
          const body = new URLSearchParams((await readBody(req)).toString('utf8'));
          const path = body.get('path');
          if (body.get('isdir') === '1') {
            state.dirs.add(path);
            return sendJson(res, 200, { errno: 0, path });
          }
          const fsId = String(state.nextFsId++);
          const size = state.remoteSize ?? Number(body.get('size'));
          const md5 = state.remoteMd5 ?? 'unknown';
          state.files.set(path, { fsId, path, size, md5 });
          return sendJson(res, 200, { errno: 0, fs_id: Number(fsId), path, size, md5 });
        }
        if (req.method === 'POST' && method === 'precreate') {
          const body = new URLSearchParams((await readBody(req)).toString('utf8'));
          const blocks = JSON.parse(body.get('block_list') || '[]');
          state.lastBlocks = blocks;
          return sendJson(res, 200, {
            errno: 0,
            uploadid: 'upload-1',
            return_type: state.rapid ? 2 : 1,
            block_list: state.rapid ? [] : blocks.map((_, index) => index),
          });
        }
        return sendJson(res, 200, { errno: -1, errmsg: `unsupported xpan method ${method}` });
      }

      if (url.pathname === '/rest/2.0/pcs/file') {
        return sendJson(res, 200, { errno: 0, servers: [{ server: state.origin }] });
      }
      if (url.pathname === '/rest/2.0/pcs/superfile2') {
        const body = await readBody(req);
        (state.uploadParts ||= []).push({
          partseq: Number(url.searchParams.get('partseq')),
          bytes: body.length,
        });
        return sendJson(res, 200, { errno: 0, md5: 'chunk-ok' });
      }

      if (url.pathname === '/rest/2.0/xpan/multimedia') {
        const ids = JSON.parse(url.searchParams.get('fsids') || '[]');
        const found = [...state.files.values()].filter((file) => ids.includes(Number(file.fsId)));
        if (!found.length) return sendJson(res, 200, { errno: -9, errmsg: 'file does not exist' });
        return sendJson(res, 200, {
          errno: 0,
          list: found.map((file) => ({
            fs_id: Number(file.fsId),
            path: file.path,
            server_filename: file.path.slice(file.path.lastIndexOf('/') + 1),
            size: file.size,
            md5: file.md5,
            dlink: `${state.origin}/download/${file.fsId}`,
            isdir: 0,
          })),
        });
      }

      const download = url.pathname.match(/^\/download\/(\d+)$/);
      if (download && req.method === 'GET') {
        const file = [...state.files.values()].find((item) => item.fsId === download[1]);
        if (!file) return sendJson(res, 404, { error: 'not_found' });
        const content = state.fileContent || Buffer.alloc(file.size, 0x61);
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        if (range) {
          const start = Number(range[1]);
          const end = range[2] ? Math.min(Number(range[2]), content.length - 1) : content.length - 1;
          if (start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${content.length}` }).end();
            return undefined;
          }
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${start}-${end}/${content.length}`,
            'Content-Length': end - start + 1,
          });
          res.end(content.subarray(start, end + 1));
          return undefined;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': content.length,
        });
        res.end(content);
        return undefined;
      }

      return sendJson(res, 404, { error: 'not_found', path: url.pathname });
    } catch (error) {
      return sendJson(res, 500, { error: error.message });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  state.origin = `http://127.0.0.1:${port}`;
  return {
    origin: state.origin,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
