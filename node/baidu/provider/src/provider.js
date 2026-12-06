import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MemoryConfigStore, configComplete, validateConfig } from './config-store.js';
import { BaiduError, ERROR_CODES } from './errors.js';
import { HttpClient } from './http.js';
import {
  joinRemote,
  normalizeAuthorizedPath,
  normalizeRemotePath,
  remoteBasename,
  remoteDirname,
  validateName,
} from './paths.js';

export const CHUNK_SIZE = 4 * 1024 * 1024;
export const BAIDU_APP_ID = '250528';
export const OAUTH_CALLBACK_PATH = '/api/baidu/oauth/callback';
export const OAUTH_SCOPE = 'nd_open_read,nd_open_write';

const DEFAULT_ENDPOINTS = {
  oauth: 'https://pan.baidu.com',
  pan: 'https://pan.baidu.com',
  pcs: 'https://d.pcs.baidu.com',
};
const REFRESH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
const refreshLocks = new Map();

function authorizedPaths(config) {
  const paths = config?.token?.authorized_paths;
  if (!Array.isArray(paths)) return [];
  return [...new Set(paths.map(normalizeAuthorizedPath))];
}

function configuredRoot(config, requestedRoot) {
  const roots = authorizedPaths(config);
  const candidate = requestedRoot || config.rootPath;
  if (!candidate) {
    if (roots.length !== 1) {
      throw new BaiduError(
        ERROR_CODES.INVALID_CONFIG,
        '请从本次授权目录中明确选择一个节点目录',
      );
    }
    return roots[0];
  }
  const normalized = normalizeAuthorizedPath(candidate);
  const boundary = roots.find(
    (root) => root === '/' || normalized === root || normalized.startsWith(`${root}/`),
  );
  if (!boundary) {
    throw new BaiduError(ERROR_CODES.PATH_OUTSIDE_APP, '节点目录不在本次授权范围内', {
      details: { path: normalized, authorizedPaths: roots },
    });
  }
  return normalizeRemotePath(normalized, boundary);
}

function formBody(values) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) form.set(key, String(value));
  }
  return form;
}

function tokenFromResponse(response, previous, now) {
  const data = response?.data || response;
  if (!data?.access_token || !data?.refresh_token) {
    throw new BaiduError(ERROR_CODES.BAD_RESPONSE, '百度未返回完整令牌', {
      details: { hasAccessToken: Boolean(data?.access_token), hasRefreshToken: Boolean(data?.refresh_token) },
    });
  }
  const paths = Array.isArray(data.authorized_paths)
    ? [...new Set(data.authorized_paths.map(normalizeAuthorizedPath))]
    : authorizedPaths({ token: previous });
  if (!paths.length) {
    throw new BaiduError(ERROR_CODES.BAD_RESPONSE, '百度未返回 authorized_paths', {
      details: { missingAuthorizedPaths: true },
    });
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: now + Number(data.expires_in || 0) * 1000,
    scope: data.scope || '',
    authorized_paths: paths,
  };
}

/**
 * 百度网盘 provider 验证模块。
 * 接口形状对照技术方案 CloudProvider：auth / quota / list / upload / verify。
 * 刻意不提供远端删除，遵循“远端只增不删”。
 */
export class BaiduProvider {
  constructor({
    store = new MemoryConfigStore(),
    endpoints = {},
    fetchImpl,
    retry,
    minIntervalMs = 120,
    chunkSize = CHUNK_SIZE,
    autoCreateRoot = false,
    rootPath = null,
    refreshKey = null,
    now = () => Date.now(),
    sleep,
  } = {}) {
    this.store = store;
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...endpoints };
    this.chunkSize = chunkSize;
    this.autoCreateRoot = autoCreateRoot;
    this.rootPath = rootPath ? normalizeAuthorizedPath(rootPath) : null;
    this.refreshKey = refreshKey || store;
    this.now = now;
    this.http = new HttpClient({ fetchImpl, retry, minIntervalMs, sleep });
  }

  id() {
    return 'baidu';
  }

  async #config(required = true) {
    const config = await this.store.load();
    if (!configComplete(config)) {
      if (required) {
        throw new BaiduError(ERROR_CODES.NOT_CONFIGURED, '请先填写开放平台应用信息');
      }
      return null;
    }
    return config;
  }

  async state() {
    const config = await this.#config(false);
    if (!config) return 'unconfigured';
    const token = config.token;
    if (!token?.access_token) return 'configured';
    if (token.expires_at && token.expires_at <= this.now()) return 'expired';
    return 'authorized';
  }

  async status() {
    const config = await this.#config(false);
    const state = await this.state();
    const paths = authorizedPaths(config);
    return {
      provider: this.id(),
      state,
      configured: configComplete(config),
      authorized: state === 'authorized',
      appKeyHint: config?.appKey ? `••••${config.appKey.slice(-4)}` : '',
      root: state === 'authorized' && (this.rootPath || paths.length === 1)
        ? configuredRoot(config, this.rootPath)
        : '',
      authorizedPaths: paths,
      oauth: {
        mode: 'callback',
        redirectUri: config?.redirectUri || '',
        scope: OAUTH_SCOPE,
      },
      tokenExpiresAt: config?.token?.expires_at || null,
      hasRefreshToken: Boolean(config?.token?.refresh_token),
    };
  }

  async configure(input) {
    const nextConfig = validateConfig(input);
    const current = await this.#config(false);
    const credentialsChanged =
      !current ||
      current.appKey !== nextConfig.appKey ||
      current.secretKey !== nextConfig.secretKey ||
      current.redirectUri !== nextConfig.redirectUri;
    await this.store.save({
      ...nextConfig,
      token: credentialsChanged ? null : current?.token || null,
      pendingAuth: credentialsChanged ? null : current?.pendingAuth || null,
      updatedAt: new Date().toISOString(),
    });
    return this.status();
  }

  async beginAuth() {
    const config = await this.#config();
    const state = randomBytes(32).toString('base64url');
    const pendingAuth = { state, startedAt: this.now(), error: null };
    await this.store.save({ ...config, pendingAuth, updatedAt: new Date().toISOString() });
    const url = new URL('/union/oauth/authorize', this.endpoints.oauth);
    url.searchParams.set('client_id', config.appKey);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('scope', OAUTH_SCOPE);
    url.searchParams.set('state', state);
    url.searchParams.set('show_dir', '1');
    return {
      url: url.toString(),
      mode: 'callback',
      redirectUri: config.redirectUri,
      scope: OAUTH_SCOPE,
      state,
    };
  }

  async completeAuth(code, state) {
    const value = String(code ?? '').trim();
    if (!value || value.length > 512) {
      throw new BaiduError(ERROR_CODES.INVALID_AUTH_CODE, '授权码无效');
    }
    const config = await this.#config();
    const pending = config.pendingAuth;
    if (!pending?.state || !state || pending.state !== state) {
      throw new BaiduError(ERROR_CODES.INVALID_AUTH_CODE, '授权 state 校验失败');
    }
    if (this.now() - Number(pending.startedAt || 0) > AUTH_CODE_TTL_MS) {
      throw new BaiduError(ERROR_CODES.INVALID_AUTH_CODE, '授权请求已超过 10 分钟，请重新发起');
    }
    const token = await this.#exchangeToken(
      'token',
      { code: value, redirect_uri: config.redirectUri, state },
      config,
    );
    await this.store.save({
      ...config,
      token,
      pendingAuth: null,
      updatedAt: new Date().toISOString(),
    });
    return this.status();
  }

  async disconnect() {
    await this.store.clearToken();
    return this.status();
  }

  async #exchangeToken(method, params, config) {
    const url = new URL('/xpan/oauth/get', this.endpoints.pan);
    for (const [key, value] of Object.entries({
      method,
      ...params,
      client_id: config.appKey,
      client_secret: config.secretKey,
    })) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const data = await this.http.request(url);
    return tokenFromResponse(data, config.token, this.now());
  }

  async #refreshAccessToken(config) {
    const refreshed = await this.#exchangeToken(
      'refresh_token',
      { refresh_token: config.token.refresh_token },
      config,
    );
    const next = { ...config, token: refreshed, updatedAt: new Date().toISOString() };
    await this.store.save(next);
    return { token: refreshed.access_token, config: next };
  }

  async #accessToken({ force = false } = {}) {
    let config = await this.#config();
    const token = config.token;
    if (!token?.access_token) {
      throw new BaiduError(ERROR_CODES.NOT_AUTHORIZED, '尚未完成百度账号授权');
    }
    const valid = !token.expires_at || token.expires_at > this.now() + REFRESH_WINDOW_MS;
    if (!force && valid) return { token: token.access_token, config };
    if (!token.refresh_token) {
      throw new BaiduError(ERROR_CODES.NOT_AUTHORIZED, '授权已过期，请重新连接百度网盘');
    }
    if (this.store.readOnly) {
      throw new BaiduError(ERROR_CODES.NOT_AUTHORIZED, '令牌已过期；只读模式不刷新令牌，请重新授权');
    }
    const active = refreshLocks.get(this.refreshKey);
    if (active) {
      await active;
      config = await this.#config();
      if (config.token?.access_token) return { token: config.token.access_token, config };
    }
    const refresh = this.#refreshAccessToken(config);
    refreshLocks.set(this.refreshKey, refresh);
    try {
      return await refresh;
    } finally {
      if (refreshLocks.get(this.refreshKey) === refresh) refreshLocks.delete(this.refreshKey);
    }
  }

  async #requestWithToken(base, path, query = {}, options = {}) {
    const { token } = await this.#accessToken();
    const url = new URL(path, base);
    return this.http.request(url, { ...options, query, authToken: token });
  }

  #pan(path, query, options) {
    return this.#requestWithToken(this.endpoints.pan, path, query, options);
  }

  #pcs(path, query, options) {
    return this.#requestWithToken(this.endpoints.pcs, path, query, options);
  }

  async quota() {
    const [user, quota] = await Promise.all([
      this.#pan('/rest/2.0/xpan/nas', { method: 'uinfo', vip_version: 'v2' }),
      this.#pan('/api/quota', { checkfree: 1, checkexpire: 1 }),
    ]);
    return { user, quota };
  }

  async list(dir = null, { start = 0, limit = 200, signal } = {}) {
    const config = await this.#config();
    const root = configuredRoot(config, this.rootPath);
    const remoteDir = normalizeRemotePath(dir ?? root, root);
    const safeStart = Math.max(0, Number(start) || 0);
    const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
    const fetchList = () =>
      this.#pan('/rest/2.0/xpan/file', {
        method: 'list',
        dir: remoteDir,
        start: safeStart,
        limit: safeLimit,
        order: 'name',
        desc: 0,
        web: 1,
        folder: 0,
        showempty: 0,
      }, { signal });

    let data;
    try {
      data = await fetchList();
    } catch (error) {
      if (error.code !== ERROR_CODES.NOT_FOUND || remoteDir !== root || !this.autoCreateRoot) {
        throw error;
      }
      await this.#createDirectory(root);
      try {
        data = await fetchList();
      } catch (retryError) {
        if (retryError.code !== ERROR_CODES.NOT_FOUND) throw retryError;
        data = { list: [] };
      }
    }
    return {
      dir: remoteDir,
      root,
      list: Array.isArray(data.list) ? data.list : [],
      hasMore: Boolean(data.has_more),
    };
  }

  async #createDirectory(remotePath) {
    return this.#pan(
      '/rest/2.0/xpan/file',
      { method: 'create' },
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody({ path: remotePath, isdir: 1, rtype: 1 }),
      },
    );
  }

  async mkdir(dir, name) {
    const config = await this.#config();
    const root = configuredRoot(config, this.rootPath);
    const parent = normalizeRemotePath(dir ?? root, root);
    const safeName = validateName(name, '文件夹名称');
    const remotePath = normalizeRemotePath(joinRemote(parent, safeName), root);
    const data = await this.#createDirectory(remotePath);
    return { path: remotePath, root, ...data };
  }

  async stat(remotePath, { signal } = {}) {
    const config = await this.#config();
    const root = configuredRoot(config, this.rootPath);
    const path = normalizeRemotePath(remotePath, root);
    if (path === root) return { path, isdir: 1, server_filename: remoteBasename(root) || '/' };
    const parent = remoteDirname(path);
    const name = remoteBasename(path);
    const limit = 200;
    let start = 0;
    let previousPage;
    while (true) {
      const { list, hasMore } = await this.list(parent, { start, limit, signal });
      const signature = JSON.stringify(list.map((item) => [item.fs_id, item.path]));
      if (signature === previousPage || (!list.length && hasMore)) {
        throw new BaiduError(ERROR_CODES.BAD_RESPONSE, '百度目录分页未推进');
      }
      const entry = list.find(
        (item) => item.server_filename === name || remoteBasename(item.path || '') === name,
      );
      if (entry) return entry;
      if (!hasMore && list.length < limit) break;
      previousPage = signature;
      start += list.length;
    }
    throw new BaiduError(ERROR_CODES.NOT_FOUND, '文件或目录不存在', { details: { path } });
  }

  /**
   * 完整冷备上传链路：
   * 分片 MD5 → precreate →（秒传）→ locateupload → superfile2 → create → filemetas 校验。
   */
  async upload(localFile, {
    remoteDir = null,
    fileName = null,
    verify = true,
    onProgress = () => {},
  } = {}) {
    const config = await this.#config();
    const root = configuredRoot(config, this.rootPath);
    const localPath = String(localFile ?? '');
    if (!localPath) {
      throw new BaiduError(ERROR_CODES.INVALID_LOCAL_FILE, '本地文件路径不能为空');
    }
    let info;
    try {
      info = await stat(localPath);
    } catch (cause) {
      throw new BaiduError(ERROR_CODES.INVALID_LOCAL_FILE, '本地文件不可访问', { cause });
    }
    if (!info.isFile()) {
      throw new BaiduError(ERROR_CODES.INVALID_LOCAL_FILE, '上传源必须是普通文件');
    }

    const name = validateName(fileName || remoteBasename(localPath), '文件名');
    const dir = normalizeRemotePath(remoteDir ?? root, root);
    const remotePath = normalizeRemotePath(joinRemote(dir, name), root);
    const size = info.size;
    const blocks = [];
    const wholeHash = createHash('md5');

    if (size > 0) {
      const handle = await open(localPath, 'r');
      try {
        for (let offset = 0; offset < size; offset += this.chunkSize) {
          const length = Math.min(this.chunkSize, size - offset);
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          if (bytesRead !== length) {
            throw new BaiduError(ERROR_CODES.UPLOAD_FAILED, '读取本地文件不完整');
          }
          wholeHash.update(buffer);
          blocks.push({
            offset,
            length,
            md5: createHash('md5').update(buffer).digest('hex'),
          });
        }
      } finally {
        await handle.close();
      }
    }
    const md5 = wholeHash.digest('hex');
    onProgress({ phase: 'hashing', totalBytes: size, chunkCount: blocks.length });

    const precreate = await this.#pan(
      '/rest/2.0/xpan/file',
      { method: 'precreate' },
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody({
          path: remotePath,
          size,
          isdir: 0,
          autoinit: 1,
          rtype: 3,
          block_list: JSON.stringify(blocks.map((block) => block.md5)),
        }),
      },
    );

    const requested = Array.isArray(precreate.block_list)
      ? precreate.block_list.map(Number)
      : blocks.map((_, index) => index);
    const rapidUpload = Number(precreate.return_type) === 2 || requested.length === 0;

    if (!rapidUpload) {
      const located = await this.#pcs('/rest/2.0/pcs/file', {
        method: 'locateupload',
        appid: BAIDU_APP_ID,
        path: remotePath,
        uploadid: precreate.uploadid,
        upload_version: '2.0',
      });
      const server = located.servers?.[0]?.server || located.server;
      if (!server) {
        throw new BaiduError(ERROR_CODES.NO_UPLOAD_SERVER, '百度未返回可用的上传服务器');
      }
      const uploadBase = /^https?:\/\//i.test(server) ? server : `https://${server}`;
      const { token } = await this.#accessToken();
      const handle = await open(localPath, 'r');
      let uploadedBytes = 0;
      try {
        for (const index of requested) {
          const block = blocks[index];
          if (!block) {
            throw new BaiduError(ERROR_CODES.UPLOAD_FAILED, `百度请求了无效分片 ${index}`);
          }
          const buffer = Buffer.allocUnsafe(block.length);
          const { bytesRead } = await handle.read(buffer, 0, block.length, block.offset);
          if (bytesRead !== block.length) {
            throw new BaiduError(ERROR_CODES.UPLOAD_FAILED, '读取上传分片不完整');
          }
          const form = new FormData();
          form.append('file', new Blob([buffer]), name);
          await this.http.request(new URL('/rest/2.0/pcs/superfile2', uploadBase), {
            method: 'POST',
            query: {
              method: 'upload',
              path: remotePath,
              type: 'tmpfile',
              uploadid: precreate.uploadid,
              partseq: index,
            },
            authToken: token,
            body: form,
          });
          uploadedBytes += block.length;
          onProgress({
            phase: 'uploading',
            chunkIndex: index,
            chunkCount: blocks.length,
            uploadedBytes,
            totalBytes: size,
          });
        }
      } finally {
        await handle.close();
      }
    }

    onProgress({ phase: 'creating', totalBytes: size, chunkCount: blocks.length });
    const created = await this.#pan(
      '/rest/2.0/xpan/file',
      { method: 'create' },
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody({
          path: remotePath,
          size,
          isdir: 0,
          uploadid: precreate.uploadid,
          rtype: 3,
          block_list: JSON.stringify(blocks.map((block) => block.md5)),
        }),
      },
    );

    let fsId = created.fs_id ?? created.fsid ?? null;
    if (fsId === null) {
      const entry = await this.stat(remotePath);
      fsId = entry.fs_id ?? null;
    }

    let verified = false;
    let verifiedAt = null;
    if (verify) {
      onProgress({ phase: 'verifying', totalBytes: size, chunkCount: blocks.length });
      const result = await this.verify({ fsId, path: remotePath, size, md5 });
      verified = result.ok;
      verifiedAt = result.verifiedAt;
    }

    return {
      provider: this.id(),
      remotePath,
      fsId,
      size,
      md5,
      chunkCount: blocks.length,
      rapidUpload,
      verified,
      verifiedAt,
    };
  }

  async #fileMeta(fsId) {
    const id = Number(fsId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BaiduError(ERROR_CODES.INVALID_PATH, '文件 ID 无效');
    }
    const data = await this.#pan('/rest/2.0/xpan/multimedia', {
      method: 'filemetas',
      fsids: JSON.stringify([id]),
      dlink: 0,
      extra: 1,
    });
    const entry = data.list?.[0];
    if (!entry) {
      throw new BaiduError(ERROR_CODES.NOT_FOUND, '远端文件不存在', { details: { fsId: id } });
    }
    return entry;
  }

  /**
   * 校验远端对象。传字符串时按路径查询；传上传回执时比对 size + md5。
   * filemetas 不返回 md5 时只校验大小，并在 checks.md5 中返回 null。
   */
  async verify(input) {
    if (typeof input === 'string') {
      const entry = await this.stat(input);
      return {
        ok: true,
        fsId: entry.fs_id ?? null,
        path: entry.path || input,
        size: entry.size ?? null,
        md5: entry.md5 || entry.content_md5 || null,
        checks: { size: null, md5: null },
        verifiedAt: new Date().toISOString(),
      };
    }

    if (!input || typeof input !== 'object') {
      throw new BaiduError(ERROR_CODES.INVALID_PATH, '校验参数无效');
    }
    const entry = input.fsId
      ? await this.#fileMeta(input.fsId)
      : await this.stat(input.path);
    const remoteMd5 = entry.md5 || entry.content_md5 || null;
    const expectedSize = input.size ?? null;
    const expectedMd5 = input.md5 ?? null;
    const checks = {
      size: expectedSize === null ? null : Number(entry.size) === Number(expectedSize),
      md5:
        expectedMd5 && remoteMd5
          ? String(remoteMd5).toLowerCase() === String(expectedMd5).toLowerCase()
          : null,
    };
    const ok = checks.size !== false && checks.md5 !== false;
    if (!ok) {
      throw new BaiduError(ERROR_CODES.VERIFY_FAILED, '远端副本不一致，已保留本地主库', {
        details: {
          expected: { size: expectedSize, md5: expectedMd5 },
          remote: { size: entry.size ?? null, md5: remoteMd5 },
          checks,
        },
      });
    }
    return {
      ok,
      fsId: entry.fs_id ?? input.fsId ?? null,
      path: entry.path || input.path,
      size: entry.size ?? null,
      md5: remoteMd5,
      checks,
      verifiedAt: new Date().toISOString(),
    };
  }

  async #downloadResponse(fsId, { expectedPath, range, signal } = {}) {
    const id = Number(fsId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BaiduError(ERROR_CODES.INVALID_PATH, '文件 ID 无效');
    }
    const config = await this.#config();
    const root = configuredRoot(config, this.rootPath);
    const { token } = await this.#accessToken();
    const data = await this.#pan('/rest/2.0/xpan/multimedia', {
      method: 'filemetas',
      fsids: JSON.stringify([id]),
      dlink: 1,
      extra: 1,
    }, { signal });
    const entry = data.list?.[0];
    if (!entry) {
      throw new BaiduError(ERROR_CODES.NOT_FOUND, '远端文件不存在', { details: { fsId: id } });
    }
    const remotePath = normalizeRemotePath(entry.path, root);
    if (expectedPath != null && remotePath !== normalizeRemotePath(expectedPath, root)) {
      throw new BaiduError(ERROR_CODES.NOT_FOUND, '网盘文件位置已改变');
    }
    if (!entry.dlink) {
      throw new BaiduError(ERROR_CODES.DOWNLOAD_FAILED, '百度未返回下载地址');
    }
    const dlink = new URL(entry.dlink);
    if (!dlink.searchParams.has('access_token')) dlink.searchParams.set('access_token', token);

    const response = await this.http.requestRaw(dlink, {
      signal, headers: range ? { Range: range, 'Accept-Encoding': 'identity' } : {},
    });
    if (!response.body) {
      throw new BaiduError(ERROR_CODES.DOWNLOAD_FAILED, '下载响应为空');
    }
    return { response, entry, remotePath };
  }

  async openMedia(fsId, options) {
    const { response, entry } = await this.#downloadResponse(fsId, options);
    return { response, size: entry.size == null ? null : Number(entry.size) };
  }

  /**
   * 恢复流程用的下载能力。先写临时文件并校验，通过后再原子改名，避免坏副本覆盖目标。
   */
  async download(fsId, destination, { verify = true, signal } = {}) {
    const dest = String(destination ?? '');
    if (!dest) {
      throw new BaiduError(ERROR_CODES.DOWNLOAD_FAILED, '下载目标路径不能为空');
    }
    const { response, entry, remotePath } = await this.#downloadResponse(fsId, { signal });

    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    const temp = `${dest}.part-${randomBytes(6).toString('hex')}`;
    const hash = createHash('md5');
    const tap = new Transform({
      transform(chunk, encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body), tap, createWriteStream(temp, { mode: 0o600 }));
      const downloaded = await stat(temp);
      const md5 = hash.digest('hex');
      const remoteMd5 = entry.md5 || entry.content_md5 || null;
      const checks = {
        size: entry.size === undefined ? null : downloaded.size === Number(entry.size),
        md5: remoteMd5 ? md5 === String(remoteMd5).toLowerCase() : null,
      };
      if (verify && (checks.size === false || checks.md5 === false)) {
        await rm(temp, { force: true });
        throw new BaiduError(ERROR_CODES.VERIFY_FAILED, '下载副本校验失败', {
          details: {
            remote: { size: entry.size, md5: remoteMd5 },
            downloaded: { size: downloaded.size, md5 },
            checks,
          },
        });
      }
      await rm(dest, { force: true });
      await rename(temp, dest);
      return {
        path: dest,
        remotePath,
        size: downloaded.size,
        md5,
        remoteMd5,
        verified: verify ? checks.size !== false && checks.md5 !== false : null,
      };
    } catch (error) {
      await rm(temp, { force: true });
      if (error instanceof BaiduError) throw error;
      throw new BaiduError(ERROR_CODES.DOWNLOAD_FAILED, '下载失败', { cause: error });
    }
  }
}
