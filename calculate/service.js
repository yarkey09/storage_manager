import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDefaultRegistry } from '../node/index.js';
import {
  BaiduProvider,
  MemoryConfigStore,
  OAUTH_CALLBACK_PATH,
} from '../node/baidu/provider/index.js';
import { GRAPH_ERROR_CODES, graphError } from './core/errors.js';
import { NodeGraph } from './graph/node-graph.js';
import { CalculateRepository } from './state/repository.js';
import { folderIdentity } from './system/folder-picker.js';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v']);
const execFileAsync = promisify(execFile);
const CLIP_ROOT = fileURLToPath(new URL('../algo/vision_clip/', import.meta.url));
const CLIP_PYTHON = process.env.VISION_CLIP_PYTHON
  || join(CLIP_ROOT, '.venv', 'bin', 'python');
const CLIP_VARIANT = process.env.VISION_CLIP_VARIANT || 'int8';
const CLIP_MODEL_VARIANTS = new Map(['int8', 'fp32'].map((variant) => [
  `chinese-clip-vit-b16-${variant}`, variant,
]));
const NODE_INDEX_DIRECTORY = '.cubby';
const NODE_INDEX_FILENAME = 'node.sqlite';
const MEDIA_TAG_EDITS = 'media_tag_edits';
const BAIDU_AUTH_ERRORS = new Map([
  [20025, '百度未收到必要的授权参数，请重新发起授权'],
  [20030, '百度开放平台登记的回调地址与 Cubby 使用的地址不一致'],
  [20031, '百度开放平台应用缺少本次授权所需的权限'],
  [20034, '百度授权码已失效或已使用，请重新打开授权页'],
  [20036, '百度授权码与当前应用不匹配，请重新打开授权页'],
  [20038, '百度拒绝了应用凭据，请用同一个应用的 AppKey 和 SecretKey 新建授权'],
  [20039, '百度凭证与当前 AppKey 不匹配，请重新发起授权'],
]);

function baiduAuthorizationError(errno) {
  const code = Number(errno);
  if (!Number.isSafeInteger(code) || code === 0) return null;
  return `${BAIDU_AUTH_ERRORS.get(code) || '百度返回了授权错误，请重新发起授权'}（${code}）`;
}

function mediaTagName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 64 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw graphError(GRAPH_ERROR_CODES.INVALID_MEDIA_TAG, '标签名称须为 1–64 个字符，不能包含控制字符');
  }
  return name;
}

function baiduExchangeError(error) {
  if (error?.details?.missingAuthorizedPaths) {
    return '百度未返回已授权目录。请重新打开授权页，选择「指定目录授权」并勾选目录';
  }
  const known = baiduAuthorizationError(error?.details?.errno);
  if (known) return known;
  switch (error?.code) {
    case 'BAIDU_INVALID_AUTH_CODE':
    case 'BAIDU_NOT_AUTHORIZED':
      return '百度授权码无效、已过期或已使用，请重新打开授权页';
    case 'BAIDU_NETWORK':
      return 'Cubby 暂时无法连接百度网盘，请检查网络后重试';
    case 'BAIDU_RATE_LIMITED':
      return '百度授权请求过于频繁，请稍后重试';
    default:
      return 'Cubby 未能从百度获取访问凭证，请重新打开授权页';
  }
}

function fileId(nodeId, path) {
  return createHash('sha256').update(`${nodeId}\0${path}`).digest('hex');
}

function baiduNodeId(connectionId, rootPath) {
  return `baidu-${fileId(connectionId, rootPath)}`;
}

function indexLocationUnavailable(error) {
  return ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST'].includes(error.code)
    || (error.code === 'ERR_SQLITE_ERROR' && [8, 14].includes(error.errcode & 0xff));
}

function mediaType(path) {
  const extension = extname(path).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  return null;
}

function baiduThumbnail(entry, sizes = ['url1', 'icon', 'url2', 'url3']) {
  for (const key of sizes) {
    const value = entry.raw?.thumbs?.[key];
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && /^thumbnail\d*\.baidupcs\.com$/.test(url.hostname)
        && !url.port && !url.username && !url.password) return url.href;
    } catch { /* Invalid provider URL; try the next size. */ }
  }
  return null;
}

function invalidMediaAnalysis(message) {
  const error = new Error(message);
  error.code = 'INVALID_MEDIA_ANALYSIS';
  return error;
}

async function analyzeMediaWithClip(paths) {
  if (!paths.length) return [];
  const { stdout } = await execFileAsync(CLIP_PYTHON, [
    '-m',
    'vision_clip',
    'analyze',
    ...paths,
    '--variant',
    CLIP_VARIANT,
    '--topk',
    '10',
    '--with-vector',
    '--json',
  ], {
    cwd: CLIP_ROOT,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
  });
  const analyses = JSON.parse(stdout);
  if (!Array.isArray(analyses)) {
    throw invalidMediaAnalysis('CLIP 分析结果格式无效');
  }
  return analyses;
}

async function encodeClipQuery(query, modelId) {
  const { stdout } = await execFileAsync(CLIP_PYTHON, [
    '-m', 'vision_clip', 'embed-text', '--variant', CLIP_MODEL_VARIANTS.get(modelId), '--', query,
  ], { cwd: CLIP_ROOT, timeout: 30_000, maxBuffer: 128 * 1024 });
  const result = JSON.parse(stdout);
  if (result.modelId !== modelId || !Array.isArray(result.vector) || result.vector.length !== 512
    || !result.vector.every(Number.isFinite)) {
    throw new Error('CLIP 文本向量格式不匹配');
  }
  return result.vector;
}

export class RepositoryConfigStore {
  constructor(repository, nodeId) {
    this.repository = repository;
    this.nodeId = nodeId;
    this.readOnly = false;
  }

  async load() {
    return this.repository.getNodeConfig(this.nodeId);
  }

  async save(config) {
    return this.repository.setNodeConfig(this.nodeId, config);
  }

  async clearToken() {
    const current = await this.load();
    if (!current) return null;
    return this.save({ ...current, token: null, updatedAt: new Date().toISOString() });
  }
}

export class RepositoryBaiduConnectionStore {
  constructor(repository, connectionId) {
    this.repository = repository;
    this.connectionId = connectionId;
    this.readOnly = false;
  }

  async load() {
    return this.repository.getBaiduConnectionConfig(this.connectionId)?.config || null;
  }

  async save(config) {
    return this.repository.updateBaiduConnectionConfig(this.connectionId, config);
  }

  async clearToken() {
    const current = await this.load();
    if (!current) return null;
    return this.save({
      ...current,
      token: null,
      pendingAuth: null,
      updatedAt: new Date().toISOString(),
    });
  }
}

export class CalculateService {
  constructor(repository, {
    registry = createDefaultRegistry(),
    baiduProviderFactory = (options) => new BaiduProvider(options),
    baiduOAuthConfig = {
      appKey: process.env.BAIDU_APP_KEY,
      secretKey: process.env.BAIDU_SECRET_KEY,
      redirectUri: process.env.BAIDU_OAUTH_REDIRECT_URI,
    },
    clipAnalyzer = analyzeMediaWithClip,
    clipQueryEncoder = encodeClipQuery,
    thumbnailFetch = globalThis.fetch,
    mediaCacheRoot = join(tmpdir(), `cubby-media-cache-${process.pid}`),
    nodeIndexCacheRoot = join(dirname(repository.file), 'node-index-cache'),
  } = {}) {
    this.repository = repository;
    this.registry = registry;
    this.baiduProviderFactory = baiduProviderFactory;
    this.baiduOAuthConfig = baiduOAuthConfig;
    this.clipAnalyzer = clipAnalyzer;
    this.clipQueryEncoder = clipQueryEncoder;
    this.queryVectors = new Map();
    this.catalogIndexAttempts = new Map();
    this.thumbnailFetch = thumbnailFetch;
    this.mediaCacheRoot = mediaCacheRoot;
    this.nodeIndexCacheRoot = nodeIndexCacheRoot;
    this.mediaExports = new Map();
    this.localThumbnails = new Map();
    this.baiduThumbnails = new Map();
    this.thumbnailWorkers = Array.from({ length: 3 }, () => Promise.resolve());
    this.nodeIndexes = new Map();
    this.activeIndexOperations = new Map();
    this.openingIndexes = new Map();
    this.indexWriters = new Set();
    this.mediaAnalysisRuns = new Map();
    this.graph = NodeGraph.from(repository.loadGraph());
    this.#migrateLegacyBaiduNodes();
    this.#invalidateLegacyBaiduTokens();
    this.#mountAvailableFolderIndexes();
  }

  #mountAvailableFolderIndexes() {
    for (const definition of this.graph.snapshot().nodes) {
      if (definition.type !== 'folder') continue;
      const root = this.repository.getNodeConfig(definition.id)?.root;
      if (!root) continue;
      const cached = this.#folderIndexCache(root);
      const file = existsSync(cached) ? cached : join(root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME);
      if (!file || !existsSync(file)) continue;
      let index;
      try {
        index = new CalculateRepository(file);
        this.#initializeNodeIndex(index, definition);
        if (!index.getNodeDatabase(definition.id).exists) {
          index.copyNodeIndexFrom(this.repository, definition.id);
        }
        this.nodeIndexes.set(definition.id, {
          repository: index,
          file,
          remotePath: null,
        });
        this.repository.deleteNodeIndex(definition.id);
      } catch (error) {
        index?.close();
        if (error.code === 'NODE_DATABASE_IDENTITY_MISMATCH') throw error;
      }
    }
  }

  #folderIndexCache(root) {
    const key = createHash('sha256').update(root).digest('hex');
    return join(this.nodeIndexCacheRoot, `folder-${key}.sqlite`);
  }

  #initializeNodeIndex(index, node) {
    index.initializeNodeIndex(node, this.repository.getFormerNodeIds(node.id));
  }

  async #openInitializedIndex(file, definition) {
    const index = await CalculateRepository.open(file);
    try {
      this.#initializeNodeIndex(index, definition);
      return index;
    } catch (error) {
      index.close();
      throw error;
    }
  }

  async #withIndexOperation(nodeId, operation) {
    this.activeIndexOperations.set(nodeId, (this.activeIndexOperations.get(nodeId) || 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = this.activeIndexOperations.get(nodeId) - 1;
      if (remaining) this.activeIndexOperations.set(nodeId, remaining);
      else this.activeIndexOperations.delete(nodeId);
    }
  }

  async #ensureNodeIndex(nodeId, existingOnly = false) {
    const current = this.openingIndexes.get(nodeId);
    if (current) {
      const index = await current;
      return index || (existingOnly ? null : this.#ensureNodeIndex(nodeId));
    }
    const opening = this.#openNodeIndex(nodeId, existingOnly).finally(() => this.openingIndexes.delete(nodeId));
    this.openingIndexes.set(nodeId, opening);
    return opening;
  }

  #assertIndexIdle(nodeId) {
    if (this.indexWriters.has(nodeId)) {
      throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, '该节点正在处理索引，请稍后再试');
    }
  }

  async #writeNodeIndex(nodeId, operation) {
    this.#assertIndexIdle(nodeId);
    this.indexWriters.add(nodeId);
    try {
      return await this.#withIndexOperation(nodeId, operation);
    } finally {
      this.indexWriters.delete(nodeId);
    }
  }

  async #openNodeIndex(nodeId, existingOnly) {
    const mounted = this.nodeIndexes.get(nodeId);
    const definition = this.graph.getNode(nodeId);
    if (mounted) {
      if (definition.type !== 'folder') return mounted.repository;
      const node = this.createIoNode(nodeId);
      const status = await node.status();
      if (status.state !== 'ready') {
        throw graphError(
          GRAPH_ERROR_CODES.INVALID_NODE,
          `节点尚未就绪：${status.state}`,
          { nodeId, state: status.state },
        );
      }
      return mounted.repository;
    }
    const config = this.getNodeConfig(nodeId);
    const cachedBaidu = definition.type === 'baidu' && config.connectionId && config.rootPath
      ? join(this.nodeIndexCacheRoot, `${baiduNodeId(config.connectionId, config.rootPath)}.sqlite`)
      : null;
    const useCachedBaidu = existingOnly && cachedBaidu && existsSync(cachedBaidu);
    if (existingOnly && definition.type === 'folder'
      && (!config.root || (!existsSync(this.#folderIndexCache(config.root))
        && !existsSync(join(config.root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME))))) return null;
    if (existingOnly && !definition.enabled && !useCachedBaidu) return null;
    const node = useCachedBaidu ? null : this.createIoNode(nodeId);
    const status = node ? await node.status() : { state: 'ready', root: config.rootPath };
    if (status.state !== 'ready') {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        `节点尚未就绪：${status.state}`,
        { nodeId, state: status.state },
      );
    }

    let file;
    let index;
    let remotePath = null;
    if (definition.type === 'folder') {
      const { root } = config;
      const cached = this.#folderIndexCache(root);
      file = existsSync(cached) ? cached : join(root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME);
      try {
        index = await this.#openInitializedIndex(file, definition);
      } catch (error) {
        if (existingOnly || file === cached || !indexLocationUnavailable(error)) throw error;
        file = cached;
        index = await this.#openInitializedIndex(file, definition);
      }
    } else {
      await mkdir(this.nodeIndexCacheRoot, { recursive: true, mode: 0o700 });
      file = cachedBaidu;
      remotePath = posix.join(status.root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME);
      try {
        if (!useCachedBaidu && (!existsSync(file) || !this.repository.getStateMeta(`cloud-index:${file}`))) {
          await node.exportFile(remotePath, file, { overwrite: true, verify: false });
        }
      } catch (error) {
        const providerCode = error.details?.providerCode
          || error.details?.providerDetails?.code
          || error.cause?.code;
        if (
          error.code !== 'IO_NODE_NOT_FOUND'
          && providerCode !== 'BAIDU_NOT_FOUND'
          && !/不存在|not found/i.test(error.message)
        ) {
          throw error;
        }
        await rm(file, { force: true });
        if (existingOnly) return null;
      }
    }

    index ??= await this.#openInitializedIndex(file, definition);
    if (!index.getNodeDatabase(nodeId).exists) {
      index.copyNodeIndexFrom(this.repository, nodeId);
    }
    this.nodeIndexes.set(nodeId, { repository: index, file, remotePath });
    if (!remotePath) this.repository.deleteNodeIndex(nodeId);
    return index;
  }

  async #persistNodeIndex(nodeId) {
    const mounted = this.nodeIndexes.get(nodeId);
    if (!mounted) return;
    mounted.repository.checkpoint();
    if (!mounted.remotePath) return;
    const key = `cloud-index:${mounted.file}`;
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'cubby-index-upload-'));
    try {
      const snapshot = join(temporaryRoot, NODE_INDEX_FILENAME);
      await copyFile(mounted.file, snapshot);
      const node = this.createIoNode(nodeId);
      const status = await node.status();
      const directory = posix.dirname(mounted.remotePath);
      try {
        await node.stat(directory);
      } catch (error) {
        const providerCode = error.details?.providerCode
          || error.details?.providerDetails?.code
          || error.cause?.code;
        if (
          error.code !== 'IO_NODE_NOT_FOUND'
          && providerCode !== 'BAIDU_NOT_FOUND'
          && !/不存在|not found/i.test(error.message)
        ) {
          throw error;
        }
        await node.mkdir(status.root, NODE_INDEX_DIRECTORY);
      }
      await node.importFile(snapshot, mounted.remotePath, { overwrite: true });
      this.repository.deleteNodeIndex(nodeId);
      this.repository.setStateMeta(key, '');
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  }

  #markIndexPending(nodeId) {
    const mounted = this.nodeIndexes.get(nodeId);
    if (mounted?.remotePath) this.repository.setStateMeta(`cloud-index:${mounted.file}`, 'pending');
  }

  async #publishWorkingIndex(nodeId) {
    try {
      await this.#persistNodeIndex(nodeId);
    } catch (error) {
      const mounted = this.nodeIndexes.get(nodeId);
      if (!mounted?.remotePath) throw error;
      this.repository.setStateMeta(`cloud-index:${mounted.file}`, 'error');
    }
  }

  async publishNodeIndex(nodeId) {
    return this.#writeNodeIndex(nodeId, async () => {
      await this.#ensureNodeIndex(nodeId);
      if (this.getNodeDatabase(nodeId).cloudSync) await this.#publishWorkingIndex(nodeId);
      return this.getNodeDatabase(nodeId);
    });
  }

  #indexRepository(nodeId) {
    return this.nodeIndexes.get(nodeId)?.repository || this.repository;
  }

  #findFileRepository(fileId) {
    for (const mounted of this.nodeIndexes.values()) {
      if (mounted.repository.getFile(fileId)) return mounted.repository;
    }
    return this.repository;
  }

  closeNodeIndexes() {
    for (const mounted of this.nodeIndexes.values()) mounted.repository.close();
    this.nodeIndexes.clear();
  }

  snapshot() {
    return this.graph.snapshot();
  }

  replaceGraph(snapshot) {
    const graph = NodeGraph.from(snapshot);
    this.repository.saveGraph(graph.snapshot());
    this.graph = graph;
    return this.snapshot();
  }

  clearGraph() {
    return this.replaceGraph(new NodeGraph().snapshot());
  }

  mutateGraph(operation) {
    const draft = NodeGraph.from(this.graph.snapshot());
    const result = operation(draft);
    const remaining = new Set(draft.snapshot().nodes.map((node) => node.id));
    for (const id of this.activeIndexOperations.keys()) {
      if (!remaining.has(id)) {
        throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, '节点索引正在使用，请稍后再删除节点');
      }
    }
    this.repository.saveGraph(draft.snapshot());
    this.graph = draft;
    return result;
  }

  updateNode(nodeId, patch) {
    const current = this.graph.getNode(nodeId);
    const draft = NodeGraph.from(this.graph.snapshot());
    const node = draft.updateNode(current.id, patch);
    if (node.id === current.id) {
      this.repository.saveGraph(draft.snapshot());
    } else {
      if (this.activeIndexOperations.has(current.id)) {
        throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, '节点索引正在使用，请稍后再修改节点 ID');
      }
      this.repository.saveGraph(draft.snapshot(), {
        renamedNode: { previousId: current.id, nextId: node.id },
      });
      const mounted = this.nodeIndexes.get(current.id);
      if (mounted) {
        this.nodeIndexes.delete(current.id);
        try {
          this.#initializeNodeIndex(mounted.repository, node);
          this.nodeIndexes.set(node.id, mounted);
        } catch {
          // The saved ID history lets the index migrate when the storage is available again.
          mounted.repository.close();
        }
      }
    }
    this.graph = draft;
    return node;
  }

  #migrateLegacyBaiduNodes() {
    for (const node of this.graph.snapshot().nodes.filter((item) => item.type === 'baidu')) {
      const config = this.repository.getNodeConfig(node.id);
      if (!config || config.connectionId || !config.appKey) continue;
      const connectionId = `legacy-${node.id}`;
      const rootPath = config.rootPath || (config.appName ? `/apps/${config.appName}` : null);
      const token = config.token ? {
        ...config.token,
        authorized_paths: config.token.authorized_paths || (rootPath ? [rootPath] : []),
      } : null;
      if (!this.repository.getBaiduConnection(connectionId)) {
        this.repository.createBaiduConnection({
          id: connectionId,
          name: `${node.name}（旧授权）`,
          config: {
            appKey: config.appKey,
            secretKey: config.secretKey,
            redirectUri: config.redirectUri
              || 'http://openapi.baidu.com/oauth/2.0/login_success',
            token: null,
            legacyToken: token,
            pendingAuth: token ? { state: null, error: '旧授权协议已停用，请新建目录级授权连接' } : null,
            migration: token ? { requiresDirectoryAuthorization: true, previousRoot: rootPath } : undefined,
            updatedAt: config.updatedAt || new Date().toISOString(),
          },
        });
      }
      this.repository.setNodeConfig(node.id, { connectionId, rootPath });
    }
  }

  #invalidateLegacyBaiduTokens() {
    for (const connection of this.repository.listBaiduConnections()) {
      const stored = this.repository.getBaiduConnectionConfig(connection.id);
      const config = stored?.config;
      if (!config?.token) continue;
      // The exchange validates authorized_paths. Baidu can return basic,netdisk
      // for a valid directory grant, so the scope string is not a migration marker.
      const legacy = config.redirectUri?.includes('openapi.baidu.com/oauth/2.0')
        || !Array.isArray(config.token.authorized_paths)
        || !config.token.authorized_paths.length;
      if (!legacy) continue;
      this.repository.updateBaiduConnectionConfig(connection.id, {
        ...config,
        token: null,
        legacyToken: config.token,
        pendingAuth: {
          state: null,
          error: '旧授权协议已停用，请新建目录级授权连接',
        },
        migration: {
          requiresDirectoryAuthorization: true,
          previousRoot: config.token.authorized_paths?.[0] || null,
        },
        updatedAt: new Date().toISOString(),
      });
    }
  }

  #connectionProvider(connectionId, rootPath = null) {
    const connection = this.repository.getBaiduConnectionConfig(connectionId);
    if (!connection) {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        '百度授权连接不存在',
        { connectionId },
      );
    }
    return this.baiduProviderFactory({
      store: new RepositoryBaiduConnectionStore(this.repository, connectionId),
      rootPath,
      refreshKey: connectionId,
    });
  }

  listBaiduConnections() {
    return this.repository.listBaiduConnections();
  }

  baiduAuthorizationStatus() {
    let redirectUri;
    try {
      redirectUri = this.#validatedBaiduCallback();
    } catch (error) {
      return {
        configured: false,
        callbackOrigin: null,
        error: error.message,
      };
    }
    return {
      configured: Boolean(this.baiduOAuthConfig?.appKey?.trim()
        && this.baiduOAuthConfig?.secretKey?.trim()),
      callbackOrigin: new URL(redirectUri).origin,
      error: null,
    };
  }

  getBaiduConnection(connectionId) {
    const connection = this.repository.getBaiduConnection(connectionId);
    if (!connection) throw new Error('百度授权连接不存在');
    return connection;
  }

  async beginBaiduAuthorization(input) {
    const connectionId = `baidu-${randomUUID()}`;
    const name = String(input?.name || '百度网盘').trim().slice(0, 80);
    let created = false;
    try {
      const redirectUri = this.#validatedBaiduCallback();
      if ([input?.appKey, input?.secretKey].some((key) => key != null && typeof key !== 'string')) {
        throw new Error('AppKey 和 SecretKey 必须是文本');
      }
      const inputAppKey = input?.appKey?.trim() || '';
      const inputSecretKey = input?.secretKey?.trim() || '';
      if (Boolean(inputAppKey) !== Boolean(inputSecretKey)) {
        throw new Error('请同时填写 AppKey 和 SecretKey');
      }
      const appKey = inputAppKey || this.baiduOAuthConfig?.appKey?.trim();
      const secretKey = inputSecretKey || this.baiduOAuthConfig?.secretKey?.trim();
      if (!appKey || !secretKey) throw new Error('请填写 AppKey 和 SecretKey');
      const memory = new MemoryConfigStore();
      const validator = this.baiduProviderFactory({ store: memory });
      await validator.configure({ appKey, secretKey, redirectUri });
      this.repository.createBaiduConnection({
        id: connectionId,
        name,
        config: await memory.load(),
      });
      created = true;
      const authorization = await this.#connectionProvider(connectionId).beginAuth();
      return {
        connection: this.getBaiduConnection(connectionId),
        authorization,
      };
    } catch (error) {
      if (created) this.repository.deleteBaiduConnection(connectionId);
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        error.message || '无法生成百度授权地址',
        { providerCode: error.code || null },
      );
    }
  }

  #validatedBaiduCallback() {
    const redirectUri = String(this.baiduOAuthConfig?.redirectUri || '').trim();
    if (!redirectUri) {
      throw new Error('百度授权回调尚未配置：请在服务端设置 BAIDU_OAUTH_REDIRECT_URI');
    }
    let callback;
    try {
      callback = new URL(redirectUri);
    } catch {
      throw new Error('BAIDU_OAUTH_REDIRECT_URI 不是有效 URL');
    }
    const host = callback.hostname.toLowerCase();
    const privateHost = host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host.endsWith('.localhost');
    if (callback.protocol !== 'https:' || privateHost) {
      throw new Error('BAIDU_OAUTH_REDIRECT_URI 必须是 State API 的公共 HTTPS 地址');
    }
    if (callback.pathname !== OAUTH_CALLBACK_PATH || callback.search || callback.hash) {
      throw new Error(`BAIDU_OAUTH_REDIRECT_URI 路径必须是 ${OAUTH_CALLBACK_PATH}`);
    }
    return callback.toString();
  }

  async restartBaiduAuthorization(connectionId) {
    const stored = this.repository.getBaiduConnectionConfig(connectionId);
    if (stored?.config?.migration?.requiresDirectoryAuthorization) {
      throw new Error('旧授权协议已停用，请新建目录级授权连接');
    }
    const provider = this.#connectionProvider(connectionId);
    const { appKey, secretKey } = stored.config;
    const redirectUri = this.#validatedBaiduCallback();
    if (redirectUri !== stored.config.redirectUri) {
      await provider.configure({ appKey, secretKey, redirectUri });
    }
    const authorization = await provider.beginAuth();
    return { connection: this.getBaiduConnection(connectionId), authorization };
  }

  async completeBaiduAuthorization({ code, state, error, errno }) {
    const pending = this.repository.findBaiduConnectionByAuthState(state);
    if (!pending) throw new Error('授权 state 无效或已过期');
    if (error || (errno && errno !== '0')) {
      const message = error === 'access_denied'
        ? '用户取消了百度网盘授权'
        : baiduAuthorizationError(errno) || '百度授权失败，请重新发起授权';
      this.repository.updateBaiduConnectionConfig(pending.id, {
        ...pending.config,
        pendingAuth: {
          ...pending.config.pendingAuth,
          error: message,
        },
      });
      throw new Error(message);
    }
    try {
      await this.#connectionProvider(pending.id).completeAuth(code, state);
    } catch (exchangeError) {
      const message = baiduExchangeError(exchangeError);
      const current = this.repository.findBaiduConnectionByAuthState(state);
      if (current) {
        this.repository.updateBaiduConnectionConfig(current.id, {
          ...current.config,
          pendingAuth: { ...current.config.pendingAuth, error: message },
        });
      }
      throw new Error(message);
    }
    return this.getBaiduConnection(pending.id);
  }

  deleteBaiduConnection(connectionId) {
    const usedBy = this.graph.snapshot().nodes.filter(
      (node) => node.type === 'baidu'
        && this.repository.getNodeConfig(node.id)?.connectionId === connectionId,
    );
    if (usedBy.length) {
      throw new Error(`该授权连接仍被 ${usedBy.length} 个节点使用`);
    }
    if (!this.repository.deleteBaiduConnection(connectionId)) {
      throw new Error('百度授权连接不存在');
    }
  }

  async createManagedNode(definition, config) {
    let managedDefinition = definition;
    let persistedConfig = config;
    let status;
    let storedNodeId = null;
    const existingBinding = (type, matches) => this.graph.listNodes().find((node) => (
      node.type === type && matches(this.repository.getNodeConfig(node.id))
    ));
    try {
      if (definition?.type === 'folder') {
        const identity = await folderIdentity(config?.root);
        const storedIndexFile = join(
          identity.path,
          NODE_INDEX_DIRECTORY,
          NODE_INDEX_FILENAME,
        );
        if (existsSync(storedIndexFile)) {
          storedNodeId = CalculateRepository.readStoredNodeId(storedIndexFile);
        }
        managedDefinition = {
          ...definition,
          id: existingBinding('folder', (saved) => saved?.root === identity.path)?.id
            || (storedNodeId ? this.repository.getCurrentNodeId(storedNodeId) : identity.id),
          name: identity.name,
        };
        persistedConfig = { ...config, root: identity.path };
        const candidate = this.registry.create({ ...managedDefinition, config: persistedConfig });
        status = await candidate.status();
        if (status.state !== 'ready') {
          throw new Error(status.error || '本地文件夹不可访问');
        }
      } else if (definition?.type === 'baidu') {
        const connectionId = String(config?.connectionId || '').trim();
        const rootPath = String(config?.rootPath || '').trim();
        const connection = this.getBaiduConnection(connectionId);
        if (connection.state !== 'authorized') {
          throw new Error('百度授权连接尚未完成授权');
        }
        if (!connection.authorizedPaths.includes(rootPath)) {
          throw new Error('节点目录必须从本次 authorized_paths 中选择');
        }
        managedDefinition = {
          ...definition,
          id: existingBinding('baidu', (saved) => (
            saved?.connectionId === connectionId && saved.rootPath === rootPath
          ))?.id || baiduNodeId(connectionId, rootPath),
          name: posix.basename(rootPath) || connection.name,
        };
        const provider = this.#connectionProvider(connectionId, rootPath);
        const candidate = this.registry.create(
          { ...managedDefinition, config: {} },
          { provider },
        );
        status = await candidate.status();
        if (status.state !== 'ready') throw new Error('百度网盘授权未完成');
        await candidate.list(status.root);
        persistedConfig = { connectionId, rootPath };
      } else {
        throw new Error(`不支持的节点类型：${definition?.type || '(empty)'}`);
      }
    } catch (error) {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        error.message || '节点访问验证失败',
        {
          nodeId: definition?.id || null,
          type: definition?.type || null,
          providerCode: error.details?.providerCode || error.code || null,
        },
      );
    }

    const existing = this.graph.snapshot().nodes.find((node) => node.id === managedDefinition.id);
    if (existing) {
      const saved = this.repository.getNodeConfig(existing.id);
      if (existing.type !== managedDefinition.type || (existing.type === 'baidu'
        && (saved?.connectionId !== persistedConfig.connectionId || saved?.rootPath !== persistedConfig.rootPath))) {
        throw graphError(GRAPH_ERROR_CODES.NODE_EXISTS, `节点 ID 已被使用：${existing.id}`);
      }
      if (existing.type === 'folder' && saved?.root !== persistedConfig.root) {
        if (saved?.root && storedNodeId !== existing.id
          && !this.repository.getFormerNodeIds(existing.id).includes(storedNodeId)) {
          throw graphError(GRAPH_ERROR_CODES.NODE_EXISTS, `节点 ID 已被使用：${existing.id}`);
        }
        this.setNodeConfig(existing.id, persistedConfig);
        await this.loadNodeDatabase(existing.id);
      }
      return { node: existing, status, reused: true };
    }

    const node = this.mutateGraph((graph) => graph.addNode(managedDefinition));
    try {
      this.repository.setNodeConfig(node.id, persistedConfig);
    } catch (error) {
      this.mutateGraph((graph) => graph.removeNode(node.id, { cascade: true }));
      throw error;
    }
    return { node, status };
  }

  getNodeConfig(nodeId) {
    this.graph.getNode(nodeId);
    return this.repository.getNodeConfig(nodeId) || {};
  }

  setNodeConfig(nodeId, config) {
    this.graph.getNode(nodeId);
    this.#assertIndexIdle(nodeId);
    this.nodeIndexes.get(nodeId)?.repository.close();
    this.nodeIndexes.delete(nodeId);
    return this.repository.setNodeConfig(nodeId, config);
  }

  createIoNode(nodeId) {
    const definition = this.graph.getNode(nodeId);
    const config = this.getNodeConfig(nodeId);
    const dependencies = definition.type === 'baidu'
      ? {
          provider: this.#connectionProvider(config.connectionId, config.rootPath),
        }
      : {};
    return this.registry.create({ ...definition, config }, dependencies);
  }

  async nodeStatus(nodeId) {
    const node = this.createIoNode(nodeId);
    const status = await node.status();
    const config = this.getNodeConfig(nodeId);
    let indexStats = null;
    try {
      indexStats = this.#indexRepository(nodeId).getIndexedFileStats(nodeId);
      if (!indexStats && node.type === 'baidu' && config.connectionId && config.rootPath) {
        const cache = join(this.nodeIndexCacheRoot, `${baiduNodeId(config.connectionId, config.rootPath)}.sqlite`);
        if (existsSync(cache)) indexStats = CalculateRepository.readIndexedFileStats(cache, nodeId);
      }
    } catch {
      // An unavailable local index should not hide the node's connection state.
    }
    return { ...status, root: status.root || config.root || config.rootPath, indexStats };
  }

  async listNodeContent(nodeId, path = null) {
    const node = this.createIoNode(nodeId);
    const status = await node.status();
    if (status.state !== 'ready') {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        `节点尚未就绪：${status.state}`,
        { nodeId, state: status.state },
      );
    }
    const root = node.type === 'baidu' ? status.root : '';
    const currentPath = path == null || path === '' ? root : path;
    const listed = await node.list(currentPath);
    const entries = Array.isArray(listed) ? listed : listed.entries;
    const visibleEntries = currentPath === root
      ? (entries || []).filter((entry) => entry.name !== NODE_INDEX_DIRECTORY)
      : (entries || []);
    return {
      nodeId,
      root: Array.isArray(listed) ? root : listed.root,
      path: Array.isArray(listed) ? currentPath : listed.path,
      hasMore: Array.isArray(listed) ? false : Boolean(listed.hasMore),
      entries: visibleEntries.map((entry) => {
        const type = entry.kind === 'file' ? mediaType(entry.path) : null;
        return {
          ...entry,
          mediaType: type,
          thumbnailUrl: type && node.type === 'baidu' ? this.#rememberBaiduThumbnail(nodeId, entry) : null,
        };
      }),
    };
  }

  #rememberBaiduThumbnail(nodeId, entry) {
    const url = baiduThumbnail(entry);
    if (!url) return null;
    const key = createHash('sha256').update(`${nodeId}\0${url}`).digest('hex');
    this.baiduThumbnails.delete(key);
    this.baiduThumbnails.set(key, { nodeId, url });
    if (this.baiduThumbnails.size > 4096) this.baiduThumbnails.delete(this.baiduThumbnails.keys().next().value);
    return `/api/nodes/${encodeURIComponent(nodeId)}/thumbnail?key=${key}`;
  }

  async loadBaiduThumbnail(nodeId, key) {
    const entry = this.baiduThumbnails.get(key);
    if (entry?.nodeId !== nodeId || this.graph.getNode(nodeId).type !== 'baidu') return null;
    return this.#fetchThumbnail(entry.url);
  }

  async #fetchThumbnail(url) {
    if (!url) return null;
    try {
      const response = await this.thumbnailFetch(url, { redirect: 'error', signal: AbortSignal.timeout(6000) });
      const type = response.headers.get('content-type')?.split(';')[0];
      if (!response.ok || !response.body || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type)) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > 512 * 1024) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
      return length ? { type, bytes: Buffer.concat(chunks, length) } : null;
    } catch {
      return null;
    }
  }

  async prepareLocalThumbnail(nodeId, path) {
    const node = this.createIoNode(nodeId);
    if (node.type !== 'folder' || !path || !mediaType(path)) return null;
    let file;
    try {
      file = await node.resolveReadableFile(path);
    } catch {
      return null;
    }
    const key = JSON.stringify([file.absolute, file.size, file.modifiedAt]);
    let pending = this.localThumbnails.get(key);
    if (pending) {
      this.localThumbnails.delete(key);
      this.localThumbnails.set(key, pending);
      return pending;
    }
    const worker = this.thumbnailWorkers.shift();
    pending = worker.then(async () => {
      const { stdout } = await execFileAsync('ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-protocol_whitelist', 'file,pipe',
        '-format_whitelist', 'image2,jpeg_pipe,png_pipe,gif,webp_pipe,bmp_pipe,mov,matroska,webm,avi',
        '-threads', '1', '-i', file.absolute, '-map', '0:V:0',
        '-filter_threads', '1', '-vf', 'scale=128:128:force_original_aspect_ratio=decrease:force_divisible_by=2',
        '-frames:v', '1', '-c:v', 'mjpeg', '-threads', '1', '-f', 'image2pipe', 'pipe:1',
      ], { encoding: 'buffer', maxBuffer: 256 * 1024, timeout: 8_000 });
      return stdout.length ? stdout : null;
    }).catch(() => null);
    this.thumbnailWorkers.push(pending);
    this.localThumbnails.set(key, pending);
    if (this.localThumbnails.size > 256) {
      this.localThumbnails.delete(this.localThumbnails.keys().next().value);
    }
    return pending;
  }

  async configureNode(nodeId, input) {
    const definition = this.graph.getNode(nodeId);
    if (definition.type === 'folder') {
      this.setNodeConfig(nodeId, input);
      return this.createIoNode(nodeId).status();
    }
    throw new Error('百度节点目录不可直接改写，请重新创建节点并选择授权目录');
  }

  async scanNode(nodeId, { persist = true } = {}) {
    return this.#writeNodeIndex(nodeId, () => this.#scanNode(nodeId, persist));
  }

  async *#scanDirectory(node, path) {
    if (node.type !== 'baidu') {
      yield* await node.list(path);
      return;
    }
    const limit = 200;
    const seen = new Set();
    for (let start = 0; ;) {
      const { entries, hasMore } = await node.list(path, { start, limit });
      for (const entry of entries) {
        if (seen.has(entry.path)) {
          throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '百度目录分页结果重复，请稍后重新扫描');
        }
        seen.add(entry.path);
        yield entry;
      }
      if (!hasMore && entries.length < limit) break;
      if (!entries.length) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '百度目录分页未推进，请稍后重新扫描');
      }
      start += entries.length;
    }
  }

  async #scanNode(nodeId, persist) {
    const node = this.createIoNode(nodeId);
    const index = await this.#ensureNodeIndex(nodeId);
    const entries = [];
    const status = await node.status();
    if (status.state !== 'ready') {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        `节点尚未就绪：${status.state}`,
        { nodeId, state: status.state },
      );
    }
    const scanRoot = node.type === 'baidu' ? status.root : '';
    const queue = [scanRoot];
    while (queue.length) {
      const path = queue.shift();
      for await (const child of this.#scanDirectory(node, path)) {
        if (path === scanRoot && child.name === NODE_INDEX_DIRECTORY) continue;
        if (
          node.type === 'folder'
          && String(child.path).split(/[\\/]/)[0] === NODE_INDEX_DIRECTORY
        ) {
          continue;
        }
        const normalized = {
          id: fileId(nodeId, child.path),
          path: child.path,
          name: child.name || basename(child.path),
          kind: child.kind,
          size: Number(child.size || 0),
          modifiedAt: child.modifiedAt || null,
          md5: child.md5 || null,
          contentHash: child.contentHash || null,
          mediaType: child.kind === 'file' ? mediaType(child.path) : null,
          metadata: child.raw || {},
        };
        if (child.kind === 'file' && node.type !== 'baidu' && node.supports('fingerprint')) {
          const fingerprint = await node.fingerprint(child.path);
          normalized.md5 = fingerprint.md5 || normalized.md5;
          normalized.contentHash = fingerprint.contentHash || null;
        }
        entries.push(normalized);
        if (child.kind === 'directory') queue.push(child.path);
      }
    }
    const previous = new Map(
      index.listFiles({ nodeId }).map((file) => [file.path, file]),
    );
    this.#markIndexPending(nodeId);
    const files = index.upsertFiles(nodeId, entries, randomUUID());
    const changedMedia = files.filter((file) => {
      if (!file.mediaType) return false;
      const old = previous.get(file.path);
      return old && (
        old.size !== file.size
        || old.modifiedAt !== file.modifiedAt
        || old.md5 !== file.md5
        || old.contentHash !== file.contentHash
      );
    }).map((file) => file.id);
    index.deleteMediaForFiles(changedMedia);
    this.refreshDuplicates();
    if (persist) await this.#persistNodeIndex(nodeId);
    return files;
  }

  listFiles(filters) {
    if (filters?.nodeId) {
      return this.#indexRepository(filters.nodeId).listFiles(filters);
    }
    const files = [];
    for (const node of this.graph.snapshot().nodes) {
      files.push(...this.#indexRepository(node.id).listFiles({
        ...filters,
        nodeId: node.id,
      }));
    }
    return files.sort((left, right) => (
      left.nodeId.localeCompare(right.nodeId) || left.path.localeCompare(right.path)
    ));
  }

  async #catalogSources(refresh) {
    const nodes = this.graph.snapshot().nodes;
    // Load existing per-node snapshots without scanning source files.
    const sources = await Promise.all(nodes.map(async ({ id, name }) => {
      let status = 'unindexed';
      if (!this.nodeIndexes.has(id)) {
        const previous = this.catalogIndexAttempts.get(id);
        if (refresh || !previous || previous.until <= Date.now()) {
          try {
            await this.#withIndexOperation(id, () => this.#ensureNodeIndex(id, true));
          } catch {
            status = 'unavailable';
          }
          this.catalogIndexAttempts.set(id, { status, until: Date.now() + 60_000 });
        } else {
          status = previous.status;
        }
      }
      const repository = this.#indexRepository(id);
      if (repository.getNodeDatabase(id).exists) status = 'indexed';
      return { id, name, status, repository };
    }));
    const currentIds = new Set(this.graph.snapshot().nodes.map(({ id }) => id));
    for (const id of this.catalogIndexAttempts.keys()) {
      if (!currentIds.has(id)) this.catalogIndexAttempts.delete(id);
    }
    return sources.filter(({ id }) => currentIds.has(id));
  }

  #mediaTagEdits() {
    const data = JSON.parse(this.repository.getStateMeta(MEDIA_TAG_EDITS) || '{}');
    return { names: new Set(data.names), overrides: new Map(data.overrides) };
  }

  #mediaTagList(sources, { names, overrides }) {
    const counts = new Map([...names].map((name) => [name, 0]));
    for (const { id, repository } of sources) {
      let currentFile;
      const seen = new Set();
      for (const { fileId, name: original } of repository.mediaTagAssignments(id)) {
        if (fileId !== currentFile) {
          currentFile = fileId;
          seen.clear();
        }
        const name = overrides.has(original) ? overrides.get(original) : original;
        if (name === null || seen.has(name)) continue;
        seen.add(name);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return {
      tags: [...counts].map(([name, fileCount]) => ({ name, fileCount }))
        .sort((a, b) => b.fileCount - a.fileCount || a.name.localeCompare(b.name, 'zh-CN')),
      unavailableNodes: sources.filter(({ status }) => status === 'unavailable').length,
    };
  }

  async listMediaTags(refresh = false) {
    const sources = await this.#catalogSources(refresh);
    return this.#mediaTagList(sources, this.#mediaTagEdits());
  }

  async editMediaTags(action, value, replacement) {
    const name = mediaTagName(value);
    const next = action === 'rename' ? mediaTagName(replacement) : null;
    const sources = await this.#catalogSources(false);
    const edits = this.#mediaTagEdits();
    const current = this.#mediaTagList(sources, edits);
    const allNames = new Map(current.tags.map((tag) => [tag.name, tag.fileCount]));
    if (action !== 'create' && !allNames.has(name)) {
      throw graphError(GRAPH_ERROR_CODES.MEDIA_TAG_NOT_FOUND, '找不到该媒体标签，请刷新后重试');
    }
    if (action === 'rename' && name === next) return current;
    if ((action === 'create' && allNames.has(name)) || (next !== null && allNames.has(next))) {
      throw graphError(GRAPH_ERROR_CODES.MEDIA_TAG_EXISTS, '同名媒体标签已存在');
    }
    if (action === 'create') {
      edits.names.add(name);
    } else {
      edits.names.delete(name);
      if (next !== null) edits.names.add(next);
      // Rewrite existing aliases directly, so rename chains never require recursive resolution.
      for (const [original, displayed] of edits.overrides) {
        if (displayed === name) edits.overrides.set(original, next);
      }
      // A raw tag already redirected elsewhere must keep its current association.
      if (allNames.get(name) > 0 && !edits.overrides.has(name)) edits.overrides.set(name, next);
    }
    this.repository.setStateMeta(MEDIA_TAG_EDITS, JSON.stringify({
      names: [...edits.names], overrides: [...edits.overrides],
    }));
    return this.#mediaTagList(sources, edits);
  }

  async browseCatalog({ nodeId, mediaType, limit, offset, refresh }) {
    const sources = await this.#catalogSources(refresh);
    const files = [];
    let total = 0;
    let skip = offset;
    for (const source of sources) {
      if (nodeId && source.id !== nodeId) continue;
      const page = source.repository.catalogFiles({
        nodeId: source.id, mediaType, limit: limit - files.length, offset: skip,
      });
      total += page.total;
      skip = Math.max(0, skip - page.total);
      files.push(...page.files);
    }
    return { files, total, nodes: sources.map(({ id, name, status }) => ({ id, name, status })) };
  }

  async searchCatalog({ query, nodeId, mediaType, limit }) {
    const sources = (await this.#catalogSources(false)).filter(({ id }) => !nodeId || nodeId === id);
    const byModel = new Map();
    for (const source of sources) {
      for (const modelId of source.repository.catalogModels({ nodeId: source.id, mediaType })) {
        if (!CLIP_MODEL_VARIANTS.has(modelId)) continue;
        if (!byModel.has(modelId)) byModel.set(modelId, []);
        byModel.get(modelId).push(source);
      }
    }
    const ranked = await Promise.all([...byModel].map(async ([modelId, repositories]) => {
      const key = JSON.stringify([modelId, query]);
      let pending = this.queryVectors.get(key);
      if (!pending) {
        pending = Promise.resolve().then(() => this.clipQueryEncoder(query, modelId)).catch(() => {
          this.queryVectors.delete(key);
          throw graphError('CLIP_QUERY_UNAVAILABLE', '暂时无法运行 CLIP 搜索，请检查本机模型环境');
        });
        this.queryVectors.set(key, pending);
        if (this.queryVectors.size > 64) this.queryVectors.delete(this.queryVectors.keys().next().value);
      }
      const vector = await pending;
      // Re-read the mounted repository after inference: a node may have been removed meanwhile.
      const currentIds = new Set(this.graph.snapshot().nodes.map(({ id }) => id));
      const results = repositories.flatMap(({ id }) => currentIds.has(id)
        ? this.#indexRepository(id).searchMedia({ nodeId: id, mediaType, modelId, vector, limit })
        : []);
      return results.sort((a, b) => b.score - a.score || a.fileId.localeCompare(b.fileId)).slice(0, limit);
    }));
    // Different precision variants have independent rankings. Merge by rank, never by raw score.
    const merged = new Map();
    for (const results of ranked) {
      for (const [index, result] of results.entries()) {
        const hit = merged.get(result.fileId);
        const rank = 1 / (60 + index);
        merged.set(result.fileId, { result: hit?.result ?? result, rank: (hit?.rank ?? 0) + rank });
      }
    }
    const files = [...merged.values()]
      .sort((a, b) => b.rank - a.rank || a.result.fileId.localeCompare(b.result.fileId))
      .slice(0, limit)
      .map(({ result }) => ({
        id: result.fileId, nodeId: result.nodeId, name: result.name, path: result.path,
        size: result.size, modifiedAt: result.modifiedAt, mediaType: result.type,
        timestampS: result.type === 'video' ? result.timestampS : undefined,
      }));
    return { files, hasAnalyzedMedia: byModel.size > 0 };
  }

  async catalogThumbnail(fileId) {
    const file = this.#findFileRepository(fileId).getFile(fileId);
    if (!file?.mediaType || file.kind !== 'file') return null;
    const node = this.graph.getNode(file.nodeId);
    if (!node.enabled) return null;
    if (node.type === 'baidu') {
      const url = baiduThumbnail({ raw: file.metadata });
      return url ? this.#fetchThumbnail(url) : null;
    }
    const bytes = await this.prepareLocalThumbnail(node.id, file.path);
    return bytes ? { type: 'image/jpeg', bytes } : null;
  }

  getNodeDatabase(nodeId) {
    this.graph.getNode(nodeId);
    const repository = this.#indexRepository(nodeId);
    const state = repository.getNodeDatabase(nodeId);
    const files = repository.listFiles({ nodeId });
    const fileRows = files.filter((file) => file.kind === 'file');
    const compute = repository.getNodeComputeIndex(nodeId, this.#mediaTagEdits().overrides);
    const mounted = this.nodeIndexes.get(nodeId);
    return {
      nodeId,
      ...state,
      cloudSync: mounted?.remotePath
        ? this.repository.getStateMeta(`cloud-index:${mounted.file}`) || null
        : null,
      summary: {
        entries: files.length,
        files: fileRows.length,
        directories: files.filter((file) => file.kind === 'directory').length,
        bytes: fileRows.reduce((total, file) => total + file.size, 0),
        fingerprintedFiles: fileRows.filter((file) => file.md5).length,
        contentHashedFiles: fileRows.filter((file) => file.contentHash).length,
        mediaFiles: fileRows.filter((file) => file.mediaType).length,
        ...compute.summary,
      },
      models: compute.models,
      files: files.map((file) => ({
        ...file,
        index: compute.files[file.id] || {
          clipModels: [],
          clipVectors: 0,
          tags: [],
        },
      })),
    };
  }

  async loadNodeDatabase(nodeId) {
    return this.#withIndexOperation(nodeId, async () => {
      await this.#ensureNodeIndex(nodeId);
      return this.getNodeDatabase(nodeId);
    });
  }

  async updateNodeDatabase(nodeId) {
    return this.#writeNodeIndex(nodeId, async () => {
      await this.#scanNode(nodeId, false);
      await this.#publishWorkingIndex(nodeId);
      return this.getNodeDatabase(nodeId);
    });
  }

  refreshDuplicates() {
    const buckets = new Map();
    for (const file of this.listFiles({ kind: 'file' })) {
      const algorithm = file.contentHash ? 'sha256' : file.md5 ? 'md5' : null;
      const digest = file.contentHash || file.md5;
      if (!algorithm || !digest) continue;
      const key = `${algorithm}:${digest}:${file.size}`;
      if (!buckets.has(key)) buckets.set(key, { algorithm, digest, size: file.size, files: [] });
      buckets.get(key).files.push(file);
    }
    const groups = [...buckets.values()]
      .filter((group) => group.files.length > 1)
      .map((group) => ({
        ...group,
        id: createHash('sha256')
          .update(`${group.algorithm}\0${group.digest}\0${group.size}`)
          .digest('hex'),
      }));
    this.duplicateGroups = groups;
    return groups;
  }

  listDuplicates() {
    return this.refreshDuplicates();
  }

  createSyncTask(input) {
    const source = this.graph.getNode(input.sourceNodeId);
    const target = this.graph.getNode(input.targetNodeId);
    if (!source.enabled || !target.enabled) throw new Error('同步任务的源节点和目标节点必须启用');
    if (input.edgeId) {
      const edge = this.graph.getEdge(input.edgeId);
      if (edge.sourceId !== source.id || edge.targetId !== target.id) {
        throw new Error('同步任务节点与连线不一致');
      }
      if (this.repository.getSyncTaskForEdge(edge.id)) {
        throw graphError(GRAPH_ERROR_CODES.EDGE_EXISTS, '这条连线已有同步任务');
      }
    }
    return this.repository.createSyncTask({ ...input, id: input.id || randomUUID() });
  }

  listSyncTasks(filters) {
    return this.repository.listSyncTasks(filters);
  }

  updateSyncTask(id, patch) {
    return this.repository.updateSyncTask(id, patch);
  }

  saveMediaAnalysis(input) {
    const normalized = input.analysis ? this.#normalizeClipAnalysis(input) : input;
    const repository = this.#findFileRepository(normalized.fileId);
    const file = repository.getFile(normalized.fileId);
    if (!file) throw new Error(`文件不存在：${input.fileId}`);
    const modelId = String(normalized.modelId || '');
    if (!modelId.toLowerCase().includes('clip')) {
      throw invalidMediaAnalysis('媒体 embedding 必须来自 CLIP 模型');
    }
    const frames = normalized.frames || [];
    if (!frames.length || frames.some((frame) => (
      !Array.isArray(frame.vector)
      || !frame.vector.length
      || frame.vector.some((value) => !Number.isFinite(value))
    ))) {
      throw invalidMediaAnalysis('CLIP 分析结果缺少有效 embedding 向量');
    }
    const dimensions = new Set(frames.map((frame) => frame.vector.length));
    if (dimensions.size !== 1) {
      throw invalidMediaAnalysis('同一模型的 embedding 维度必须一致');
    }
    repository.upsertMedia({
      type: file.mediaType,
      ...normalized,
      modelId,
      algorithm: 'clip',
      modelMetadata: {
        source: 'algo/vision_clip',
        normalized: true,
        ...(normalized.modelMetadata || {}),
      },
    });
    return {
      fileId: normalized.fileId,
      indexed: true,
      algorithm: 'clip',
      modelId,
      vectors: frames.length,
      tags: normalized.tags?.length || 0,
    };
  }

  async saveAndPersistMediaAnalysis(input) {
    const fileId = input.fileId;
    const file = this.#findFileRepository(fileId).getFile(fileId);
    if (!file) return this.saveMediaAnalysis(input);
    return this.#writeNodeIndex(file.nodeId, async () => {
      this.#markIndexPending(file.nodeId);
      const result = this.saveMediaAnalysis(input);
      await this.#publishWorkingIndex(file.nodeId);
      return result;
    });
  }

  searchMedia(input) {
    const repositories = new Set([
      this.repository,
      ...[...this.nodeIndexes.values()].map((mounted) => mounted.repository),
    ]);
    const results = [];
    const tagOverrides = input.vector ? undefined : this.#mediaTagEdits().overrides;
    for (const repository of repositories) {
      results.push(...repository.searchMedia({ ...input, tagOverrides }));
    }
    const unique = new Map();
    for (const result of results) {
      const current = unique.get(result.fileId);
      if (!current || result.score > current.score) unique.set(result.fileId, result);
    }
    return [...unique.values()]
      .sort((left, right) => right.score - left.score)
      .slice(0, Math.max(1, Math.min(100, Number(input.limit) || 20)));
  }

  async prepareMediaContent(fileId) {
    const file = this.#findFileRepository(fileId).getFile(fileId);
    if (!file || file.kind !== 'file' || !file.mediaType) {
      const error = new Error('媒体文件不存在');
      error.code = 'IO_NODE_NOT_FOUND';
      throw error;
    }
    const cacheKey = createHash('sha256')
      .update(`${file.id}\0${file.size}\0${file.modifiedAt || ''}\0${file.contentHash || file.md5 || ''}`)
      .digest('hex');
    const extension = extname(file.path).toLowerCase();
    const destination = join(this.mediaCacheRoot, `${cacheKey}${extension}`);
    await mkdir(this.mediaCacheRoot, { recursive: true, mode: 0o700 });
    try {
      await access(destination);
    } catch {
      let pending = this.mediaExports.get(destination);
      if (!pending) {
        pending = this.createIoNode(file.nodeId)
          .exportFile(file.path, destination, { overwrite: true, verify: false })
          .finally(() => this.mediaExports.delete(destination));
        this.mediaExports.set(destination, pending);
      }
      await pending;
    }
    return {
      path: destination,
      name: file.name,
      type: file.mediaType,
      extension,
    };
  }

  #normalizeClipAnalysis(input) {
    const analysis = input.analysis || {};
    const modelId = analysis.embedding?.model || analysis.tags?.model;
    const frames = analysis.type === 'video'
      ? (analysis.keyframes || []).map((frame, index) => ({
        frameIndex: frame.frame_index ?? index,
        timestampS: frame.timestamp_s || 0,
        vector: frame.embedding?.vector || frame.vector,
      }))
      : [{
        frameIndex: 0,
        timestampS: 0,
        vector: analysis.embedding?.vector,
      }];
    return {
      fileId: input.fileId,
      type: analysis.type,
      modelId,
      durationS: analysis.media?.duration_s,
      width: analysis.media?.width,
      height: analysis.media?.height,
      metadata: {
        schemaVersion: analysis.schema_version,
        timingsMs: analysis.timings_ms,
      },
      modelMetadata: {
        dim: analysis.embedding?.dim,
        encoding: analysis.embedding?.encoding,
        normalized: analysis.embedding?.normalized,
      },
      frames,
      tags: analysis.tags?.items || [],
    };
  }

  getMediaAnalysisStatus(nodeId, mediaType) {
    this.graph.getNode(nodeId);
    const value = this.repository.getStateMeta(`media-analysis:${nodeId}:${mediaType}`);
    if (!value) return null;
    const state = JSON.parse(value);
    if (state.state === 'running' && this.mediaAnalysisRuns.get(nodeId)?.mediaType !== mediaType) {
      return { ...state, state: 'interrupted', phase: null, current: null };
    }
    return state;
  }

  async startMediaAnalysis(nodeId, { mediaType, retry = false } = {}) {
    if (mediaType !== 'image' && mediaType !== 'video') {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '请选择分析图片或分析视频');
    }
    const running = this.mediaAnalysisRuns.get(nodeId);
    if (running?.mediaType === mediaType) return running.ready;
    this.#assertIndexIdle(nodeId);
    const key = `media-analysis:${nodeId}:${mediaType}`;
    let ready;
    let reject;
    const started = new Promise((resolve, fail) => { ready = resolve; reject = fail; });
    const previous = this.getMediaAnalysisStatus(nodeId, mediaType);
    const run = { mediaType, ready: started, done: null };
    this.mediaAnalysisRuns.set(nodeId, run);
    run.done = this.#writeNodeIndex(nodeId, async () => {
      if (!this.clipAnalyzer) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '媒体分析未配置');
      if (this.clipAnalyzer === analyzeMediaWithClip && !existsSync(CLIP_PYTHON)) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '未安装本机 CLIP 分析环境');
      }
      const index = await this.#ensureNodeIndex(nodeId);
      if (!index.getNodeDatabase(nodeId).exists) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '请先创建文件索引');
      }
      const compute = index.getNodeComputeIndex(nodeId);
      const previousFailures = new Set(previous?.failures.map((file) => file.id));
      const files = index.listFiles({ nodeId, kind: 'file' }).filter((file) => (
        file.mediaType === mediaType && !compute.files[file.id]?.clipVectors
        && (!retry || previousFailures.has(file.id))
      ));
      const state = {
        state: 'running', phase: null, current: null, total: files.length,
        succeeded: 0, failures: [], error: null,
      };
      const save = () => this.repository.setStateMeta(key, JSON.stringify(state));
      save();
      ready(JSON.parse(JSON.stringify(state)));
      try {
        await this.#processMediaFiles(nodeId, files, state, save);
        if (state.succeeded || this.getNodeDatabase(nodeId).cloudSync === 'pending') {
          state.phase = 'publishing';
          state.current = null;
          save();
          await this.#publishWorkingIndex(nodeId);
        }
        state.state = 'completed';
      } catch {
        state.state = 'interrupted';
        state.error = '分析提前结束，已保存的结果会保留，可以继续分析';
      } finally {
        state.phase = null;
        state.current = null;
        save();
      }
    }).catch(reject).finally(() => this.mediaAnalysisRuns.delete(nodeId));
    return started;
  }

  async waitForMediaAnalysis(nodeId, mediaType) {
    await this.mediaAnalysisRuns.get(nodeId)?.done;
    return this.getMediaAnalysisStatus(nodeId, mediaType);
  }

  async #processMediaFiles(nodeId, files, state, save) {
    if (!files.length) return;
    const node = this.createIoNode(nodeId);
    const remote = node.type === 'baidu';
    const refreshedDirectories = new Map();
    const downloadImagePreview = async (file) => {
      const sizes = ['url3', 'url2', 'url1'];
      const parent = posix.dirname(file.path);
      let oldUrl;
      if (!refreshedDirectories.has(parent)) {
        oldUrl = baiduThumbnail({ raw: file.metadata }, sizes);
        const initial = await this.#fetchThumbnail(oldUrl);
        if (initial) return initial;
        const entries = new Map();
        for await (const entry of this.#scanDirectory(node, parent)) entries.set(entry.path, entry);
        refreshedDirectories.set(parent, entries);
      }
      const entry = refreshedDirectories.get(parent).get(file.path);
      if (!entry || entry.kind !== 'file' || entry.size !== file.size
        || entry.modifiedAt !== file.modifiedAt || (file.md5 && entry.md5 !== file.md5)) return null;
      for (const size of sizes) {
        const url = baiduThumbnail(entry, [size]);
        if (url && url !== oldUrl) {
          const preview = await this.#fetchThumbnail(url);
          if (preview) return preview;
        }
      }
      return null;
    };
    const report = (phase, file) => {
      state.phase = phase;
      state.current = file.path;
      save();
    };
    const fail = (file, message) => {
      state.failures.push({ id: file.id, path: file.path, message });
      save();
    };
    const analyze = async (sources) => {
      report('analyzing', sources[0].file);
      let results;
      try {
        results = await this.clipAnalyzer(sources.map((source) => source.localPath));
        if (results.length !== sources.length) throw invalidMediaAnalysis('分析结果数量不一致');
      } catch {
        if (sources.length > 1) {
          for (const source of sources) await analyze([source]);
        } else {
          fail(sources[0].file, 'CLIP 分析失败，请检查文件格式或本机模型');
        }
        return;
      }
      for (const [position, { file }] of sources.entries()) {
        try {
          this.#markIndexPending(nodeId);
          this.saveMediaAnalysis({ fileId: file.id, analysis: results[position] });
          state.succeeded += 1;
          save();
        } catch {
          fail(file, '无法保存媒体分析结果');
        }
      }
    };

    for (let offset = 0; offset < files.length;) {
      const batch = [files[offset++]];
      while (batch[0].mediaType === 'image' && batch.length < 4 && files[offset]?.mediaType === 'image') {
        batch.push(files[offset++]);
      }
      const temporaryRoot = remote ? await mkdtemp(join(tmpdir(), 'cubby-clip-')) : null;
      try {
        const sources = [];
        for (const file of batch) {
          try {
            if (!remote) {
              const { absolute } = await node.resolveReadableFile(file.path);
              sources.push({ file, localPath: absolute });
              continue;
            }
            report('downloading', file);
            if (file.mediaType === 'image') {
              const preview = await downloadImagePreview(file);
              if (!preview) {
                fail(file, '百度网盘低分辨率预览不可用');
                continue;
              }
              const extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[preview.type];
              const localPath = join(temporaryRoot, `${file.id}${extension}`);
              await writeFile(localPath, preview.bytes, { mode: 0o600 });
              sources.push({ file, localPath });
              continue;
            }
            const localPath = join(temporaryRoot, `${file.id}${extname(file.path)}`);
            const downloaded = await node.exportFile(
              file.metadata.fs_id == null ? file.path : file.metadata, localPath,
              { overwrite: true, verify: false, signal: AbortSignal.timeout(15 * 60 * 1000) },
            );
            if (file.size && downloaded.size !== file.size) {
              fail(file, '下载文件大小与目录记录不一致');
              continue;
            }
            sources.push({ file, localPath });
          } catch {
            fail(file, !remote ? '本地文件不可读' : file.mediaType === 'image' ? '百度网盘预览读取失败' : '百度网盘下载失败');
          }
        }
        if (sources.length) await analyze(sources);
      } finally {
        if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
      }
    }
  }
}
