import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { backup } from 'node:sqlite';
import { setImmediate as yieldToServer } from 'node:timers/promises';
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { threadId } from 'node:worker_threads';
import { createDefaultRegistry } from '../node/index.js';
import { isMacVolumeMetadataPath } from '../node/folder/index.js';
import { MacPhotosBridge, SYSTEM_PHOTOS_ID, SYSTEM_PHOTOS_NAME } from '../node/photos/index.js';
import {
  BaiduProvider,
  MemoryConfigStore,
  OAUTH_CALLBACK_PATH,
} from '../node/baidu/provider/index.js';
import { GRAPH_ERROR_CODES, graphError } from './core/errors.js';
import { MAX_MEDIA_ANALYSIS_BYTES } from './core/media-analysis.js';
import { NodeGraph } from './graph/node-graph.js';
import { CalculateRepository } from './state/repository.js';
import { duplicateRootIdentity, unlinkDuplicateCopy, unlinkLocalFile, verifyDuplicateFile, verifyLocalFile } from './system/duplicate-file.js';
import { isAppleDoublePath, readAppleDouble } from './system/apple-double.js';
import { ClipWorkerPool } from './system/clip-worker.js';
import { checkRuntimeEnvironment } from './system/runtime-environment.js';
import { folderIdentity, listMountedVolumes } from './system/folder-picker.js';
import { installNgrok, NGROK_ERROR_CODES, ngrokAvailable, ngrokError, startNgrokTunnel } from './system/ngrok-tunnel.js';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v']);
const execFileAsync = promisify(execFile);
const CLIP_ROOT = fileURLToPath(new URL('../algo/vision_clip/', import.meta.url));
const BUILT_IN_MEDIA_TAGS = new Set(JSON.parse(
  readFileSync(join(CLIP_ROOT, 'vision_clip', 'tags_zh.json'), 'utf8'),
).map(([name]) => name));
const CLIP_PYTHON = process.env.VISION_CLIP_PYTHON
  || join(CLIP_ROOT, '.venv', 'bin', 'python');
const CLIP_VARIANT = process.env.VISION_CLIP_VARIANT || 'int8';
const DEFAULT_CLIP_ANALYZER = Symbol('default CLIP worker');
const CLIP_MODEL_VARIANTS = new Map(['int8', 'fp32'].map((variant) => [
  `chinese-clip-vit-b16-${variant}`, variant,
]));
// Provisional cutoffs for this model family. Calibrate each variant against real queries.
const CATALOG_CLIP_MIN_SCORE = new Map([...CLIP_MODEL_VARIANTS.keys()].map((modelId) => [modelId, 0.20]));
const NODE_INDEX_DIRECTORY = '.cubby';
const NODE_INDEX_FILENAME = 'node.sqlite';
const CLOUD_INDEX_VERIFY_TIMEOUT_MS = 300_000;
const TASK_LIMITS = { inventory: 3, fingerprint: 3, media_analysis: 3, publish: 1 };
const taskQuota = (type) => type === 'cloud_inventory' ? 'inventory' : type;
const AUTO_CHECK_MS = 5_000;
const AUTO_RETRY_MS = 60_000;
const AUTO_STAGES = ['inventory', 'fingerprint', 'image', 'video', 'publish'];
const MEDIA_TAG_EDITS = 'media_tag_edits';
const CLOUD_SYNC_MESSAGES = {
  BAIDU_NOT_AUTHORIZED: '百度授权已失效，请重新连接网盘',
  BAIDU_FORBIDDEN: '百度网盘拒绝访问该位置',
  BAIDU_PATH_OUTSIDE_APP: '目标位置不在网盘授权范围内',
  BAIDU_FILE_EXISTS: '网盘上已有同名文件或文件夹',
  BAIDU_NOT_FOUND: '百度网盘找不到所需的文件或文件夹',
  BAIDU_QUOTA_EXCEEDED: '百度网盘空间不足',
  BAIDU_RATE_LIMITED: '百度网盘限制了请求频率，请稍后重试',
  BAIDU_NETWORK: '暂时无法连接百度网盘，请检查网络',
  BAIDU_NO_UPLOAD_SERVER: '百度没有返回可用的上传服务器',
  BAIDU_BAD_RESPONSE: '百度返回了无法处理的响应',
  BAIDU_VERIFY_FAILED: '网盘文件的大小或 MD5 与本机副本不一致',
  CLOUD_INDEX_CONTENT_MISMATCH: '下载的网盘副本与本机内容不一致',
  DOWNLOAD_TIMEOUT: '下载网盘副本超时，请稍后重试',
  ENOSPC: '本机磁盘空间不足',
  EACCES: '本机拒绝访问节点数据库或临时文件',
  EPERM: '系统拒绝写入节点目录',
  EROFS: '节点目录所在磁盘为只读',
  LOCAL_INDEX_BUSY: '原目录的数据库正在使用，请稍后重试',
  LOCAL_INDEX_NOT_WRITABLE: '无法写入原目录的数据库，请检查目录权限',
  LOCAL_INDEX_TARGET_CHANGED: '原目录已变化，或目标数据库不属于当前节点',
};
const BAIDU_AUTH_ERRORS = new Map([
  [20025, '百度未收到必要的授权参数，请重新发起授权'],
  [20030, '百度开放平台登记的回调地址与 Cubby 使用的地址不一致'],
  [20031, '百度开放平台应用缺少本次授权所需的权限'],
  [20034, '百度授权码已失效或已使用，请重新打开授权页'],
  [20036, '百度授权码与当前应用不匹配，请重新打开授权页'],
  [20038, '百度拒绝了应用凭据，请用同一个应用的 AppKey 和 SecretKey 新建授权'],
  [20039, '百度凭证与当前 AppKey 不匹配，请重新发起授权'],
]);

function cloudSyncFailure(step, error) {
  const candidate = error?.details?.providerCode || error?.code;
  const code = typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate)
    ? candidate
    : null;
  const details = error?.details?.providerDetails || error?.details;
  const errno = Number.isSafeInteger(details?.errno) && details.errno !== 0 ? details.errno : null;
  const status = error?.cause?.status ?? details?.httpStatus ?? error?.status;
  const httpStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
  let message = Object.hasOwn(CLOUD_SYNC_MESSAGES, code)
    ? CLOUD_SYNC_MESSAGES[code]
    : code?.startsWith('BAIDU_') ? '百度网盘未完成此操作' : 'Cubby 未能完成此操作';
  if (code === 'BAIDU_VERIFY_FAILED') {
    if (details?.checks?.size === false) message = '网盘文件的大小与本机副本不一致';
    else if (details?.checks?.md5 === false) message = '网盘返回的 MD5 与本机副本不一致';
  }
  return { step, message, code, errno, httpStatus };
}

async function contentDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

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

function duplicateConflict(message) {
  return Object.assign(new Error(message), { code: 'DUPLICATE_CLEANUP_CONFLICT' });
}

function localCleanupError(error) {
  const deleting = error.cleanupOperation === 'unlink';
  if (error.code === 'ENOENT') return '文件或目录已不存在';
  if (error.code === 'EROFS' && deleting) return '读取校验已通过，但磁盘处于只读状态，无法删除（EROFS）';
  if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
    return deleting
      ? `读取校验已通过，但系统拒绝删除（${error.code}）`
      : `读取校验时无法访问文件或目录（${error.code}）`;
  }
  if (error.code === GRAPH_ERROR_CODES.NODE_IN_USE) return error.message;
  if (error.code) {
    const code = /^E[A-Z0-9_]+$/.test(error.code) ? `（${error.code}）` : '';
    return deleting ? `读取校验已通过，但系统未能删除文件${code}` : `无法完成文件校验，请检查节点状态${code}`;
  }
  return error.message;
}

function singleDeleteAvailability(type) {
  return type === 'folder' ? null : type === 'baidu' ? '百度网盘文件不支持删除'
    : type === 'photos' ? '系统图库文件不支持删除' : '存储节点已不可用';
}

function cleanupVersion(file) {
  return createHash('sha256').update(JSON.stringify([file.id, file.size, file.modifiedAt, file.indexedAt])).digest('hex');
}

function cleanupScope({ category, nodeId, minBytes }) {
  return JSON.stringify([category, nodeId || '', category === 'large' ? minBytes : 0]);
}

function baiduNodeId(connectionId, rootPath) {
  return `baidu-${fileId(connectionId, rootPath)}`;
}

function indexLocationUnavailable(error) {
  return ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST'].includes(error.code)
    || (error.code === 'ERR_SQLITE_ERROR' && [8, 14].includes(error.errcode & 0xff));
}

function localIndexTargetChanged() {
  return Object.assign(new Error(CLOUD_SYNC_MESSAGES.LOCAL_INDEX_TARGET_CHANGED), { code: 'LOCAL_INDEX_TARGET_CHANGED' });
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
    photosBridge = new MacPhotosBridge(),
    baiduProviderFactory = (options) => new BaiduProvider(options),
    baiduOAuthConfig = {
      appKey: process.env.BAIDU_APP_KEY,
      appName: process.env.BAIDU_APP_NAME,
      secretKey: process.env.BAIDU_SECRET_KEY,
      redirectUri: process.env.BAIDU_OAUTH_REDIRECT_URI,
    },
    ngrokTunnel = {
      isAvailable: () => ngrokAvailable(),
      start: () => startNgrokTunnel(),
      install: () => installNgrok(),
    },
    clipAnalyzer = DEFAULT_CLIP_ANALYZER,
    clipWorkers = new ClipWorkerPool({
      command: CLIP_PYTHON, args: ['-m', 'vision_clip', 'worker', '--variant', CLIP_VARIANT], cwd: CLIP_ROOT,
    }),
    clipQueryEncoder = encodeClipQuery,
    thumbnailFetch = globalThis.fetch,
    mediaCacheRoot = join(tmpdir(), `cubby-media-cache-${process.pid}`),
    nodeIndexCacheRoot = join(dirname(repository.file), 'node-index-cache'),
    automaticInventory = false,
    automaticScheduling = false,
  } = {}) {
    this.repository = repository;
    this.registry = registry;
    this.photosBridge = photosBridge;
    this.baiduProviderFactory = baiduProviderFactory;
    this.baiduOAuthConfig = baiduOAuthConfig;
    this.ngrokTunnel = ngrokTunnel;
    this.baiduTunnel = null;
    this.clipAnalyzer = clipAnalyzer;
    this.clipWorkers = clipWorkers;
    this.clipEnvironmentInstall = null;
    this.automaticClipHandoffs = new Map();
    this.clipQueryEncoder = clipQueryEncoder;
    this.queryVectors = new Map();
    this.catalogIndexAttempts = new Map();
    this.cleanupRefreshes = new Map();
    this.cleanupDeletionRevision = 0;
    repository.discardUnpublishedCleanupCaches();
    this.thumbnailFetch = thumbnailFetch;
    this.mediaCacheRoot = mediaCacheRoot;
    this.nodeIndexCacheRoot = nodeIndexCacheRoot;
    this.automaticInventory = automaticInventory || automaticScheduling;
    this.automaticScheduling = automaticScheduling;
    this.automaticStarted = false;
    this.automaticInventoryRequests = new Set();
    this.automaticJobs = new Map();
    this.automaticRetryAt = new Map();
    this.backgroundTasks = new Map();
    this.waitingTaskSlots = new Map();
    for (const task of repository.listBackgroundTasks(true)) {
      repository.saveBackgroundTask({
        ...task, state: 'interrupted', updatedAt: new Date().toISOString(), phase: null,
        error: '服务已重启，任务未完成',
      }, true);
    }
    this.mediaExports = new Map();
    this.localThumbnails = new Map();
    this.baiduThumbnails = new Map();
    this.thumbnailWorkers = Array.from({ length: 3 }, () => Promise.resolve());
    this.nodeIndexes = new Map();
    this.activeIndexOperations = new Map();
    this.openingIndexes = new Map();
    this.indexWriters = new Map();
    this.browsedInventories = new Map();
    this.mediaAnalysisRuns = new Map();
    this.pendingMediaRuns = new Map();
    this.directoryRuns = new Map();
    this.directorySnapshots = new Map(repository.listDirectoryTopologies());
    this.directoryScopes = new Map();
    this.baiduDirectoryQueue = Promise.resolve();
    this.baiduPublishQueue = Promise.resolve();
    this.directoryDiscoveriesStopped = false;
    this.graph = NodeGraph.from(repository.loadGraph());
    this.#migrateLegacyBaiduNodes();
    this.#invalidateLegacyBaiduTokens();
    const folderIds = new Set(this.graph.listNodes().filter(({ type }) => type === 'folder').map(({ id }) => id));
    for (const [id, snapshot] of this.directorySnapshots) {
      if (folderIds.has(id)) {
        snapshot.entries = snapshot.entries.filter(({ path }) => !isMacVolumeMetadataPath(path));
        if (snapshot.inventoryErrors) {
          const errors = Object.entries(snapshot.inventoryErrors);
          const kept = errors.filter(([path]) => !isMacVolumeMetadataPath(path));
          snapshot.inventoryErrors = Object.fromEntries(kept);
          if (snapshot.state === 'partial' && errors.some(([path, message]) =>
            isMacVolumeMetadataPath(path) && message === snapshot.error)) {
            snapshot.error = kept[0]?.[1] ?? null;
            if (!snapshot.error) snapshot.state = 'ready';
          }
        }
      }
      this.#registerDirectoryScopes(id, snapshot.entries);
    }
    this.#mountAvailableFolderIndexes();
  }

  #mountAvailableFolderIndexes() {
    for (const definition of [...this.graph.listNodes(), ...this.#activeDirectoryIds().map((id) => this.getNode(id))]) {
      if (definition.type !== 'folder') continue;
      const root = this.getNodeConfig(definition.id).root;
      if (!root) continue;
      if (this.directoryScopes.has(definition.id) && (!existsSync(root) || realpathSync(root) !== root)) continue;
      const cached = this.#folderIndexCache(root);
      const file = existsSync(cached) ? cached : join(root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME);
      if (!file || !existsSync(file)) continue;
      let index;
      try {
        let rootIdentity = null;
        try {
          const canonicalRoot = realpathSync(root);
          const stat = lstatSync(canonicalRoot, { bigint: true });
          if (stat.isDirectory()) rootIdentity = { canonicalRoot, dev: stat.dev, ino: stat.ino };
        } catch { /* An offline folder can still have a local index cache. */ }
        index = new CalculateRepository(file);
        this.#initializeNodeIndex(index, definition);
        if (!index.getNodeDatabase(definition.id).exists) {
          index.copyNodeIndexFrom(this.repository, definition.id);
        }
        this.nodeIndexes.set(definition.id, {
          repository: index,
          file,
          remotePath: null,
          rootIdentity,
        });
        this.repository.deleteNodeIndex(definition.id);
      } catch (error) {
        index?.close();
        if (error.code === 'NODE_DATABASE_IDENTITY_MISMATCH' && !this.directoryScopes.has(definition.id)) throw error;
      }
    }
  }

  #folderIndexCache(root) {
    const key = createHash('sha256').update(root).digest('hex');
    return join(this.nodeIndexCacheRoot, `folder-${key}.sqlite`);
  }

  #initializeNodeIndex(index, node, options) {
    index.initializeNodeIndex(node, this.repository.getFormerNodeIds(node.id), options);
  }

  async #openInitializedIndex(file, definition, { baiduRootPath, alternateBaiduId } = {}) {
    const index = await CalculateRepository.open(file);
    try {
      const storedId = alternateBaiduId && index.getStateMeta('node_id');
      let importBaiduFileId;
      if (storedId && storedId === alternateBaiduId) {
        // A Baidu directory keeps the same cache when bound as a node or shown as a child.
        this.#assertBaiduIndexLocation(index, storedId, baiduRootPath);
        importBaiduFileId = (path) => fileId(definition.id, path);
      }
      this.#initializeNodeIndex(index, definition, {
        baiduRootPath, importBaiduFileId, forgetPreviousNodeId: Boolean(importBaiduFileId),
      });
      return index;
    } catch (error) {
      index.close();
      throw error;
    }
  }

  #assertBaiduIndexLocation(index, storedId, root) {
    const storedRoot = index.getStateMeta('baidu_root_path');
    const prefix = root === '/' ? root : `${root}/`;
    if (index.getStateMeta('database_role') !== 'node-index'
      || index.getStateMeta('node_type') !== 'baidu'
      || (storedRoot && storedRoot !== root)
      || index.listFiles({}).some(({ nodeId, path }) => (
        nodeId !== storedId || path === root || !path.startsWith(prefix) || posix.normalize(path) !== path
      ))) {
      throw Object.assign(new Error('节点数据库与当前百度网盘目录不匹配'), {
        code: 'NODE_DATABASE_IDENTITY_MISMATCH',
      });
    }
  }

  async #restoreBaiduIndex(node, remotePath, file, definition, root, alternateBaiduId) {
    const directory = await mkdtemp(join(this.nodeIndexCacheRoot, 'baidu-import-'));
    const downloaded = join(directory, NODE_INDEX_FILENAME);
    try {
      try {
        await node.exportFile(remotePath, downloaded, { verify: false });
      } catch (error) {
        if (error.code === 'IO_NODE_NOT_FOUND' || error.details?.providerCode === 'BAIDU_NOT_FOUND') {
          return false;
        }
        throw error;
      }
      const index = await CalculateRepository.open(downloaded);
      try {
        const storedId = index.getStateMeta('node_id');
        if (!storedId || !index.getNodeDatabase(storedId).exists) {
          const error = new Error('网盘中的节点数据库与当前授权目录不匹配');
          error.code = 'NODE_DATABASE_IDENTITY_MISMATCH';
          throw error;
        }
        this.#assertBaiduIndexLocation(index, storedId, root);
        this.#initializeNodeIndex(index, definition, {
          importBaiduFileId: (path) => fileId(definition.id, path),
          baiduRootPath: root,
          forgetPreviousNodeId: storedId === alternateBaiduId,
        });
      } finally {
        index.close();
      }
      await rename(downloaded, file);
      return true;
    } finally {
      await rm(directory, { recursive: true, force: true });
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
    let release;
    this.indexWriters.set(nodeId, new Promise((resolve) => { release = resolve; }));
    try {
      return await this.#withIndexOperation(nodeId, operation);
    } finally {
      this.indexWriters.delete(nodeId);
      release();
    }
  }

  async #writeWhenIndexIdle(nodeId, operation) {
    while (this.indexWriters.has(nodeId)) await this.indexWriters.get(nodeId);
    return this.#writeNodeIndex(nodeId, operation);
  }

  async #openNodeIndex(nodeId, existingOnly) {
    const mounted = this.nodeIndexes.get(nodeId);
    const definition = this.getNode(nodeId);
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
      mounted.rootIdentity ??= await duplicateRootIdentity(this.getNodeConfig(nodeId).root);
      return mounted.repository;
    }
    const config = this.getNodeConfig(nodeId);
    if (definition.type === 'photos') {
      const file = join(this.nodeIndexCacheRoot, `${SYSTEM_PHOTOS_ID}.sqlite`);
      if (existingOnly && !existsSync(file)) return null;
      const index = await this.#openInitializedIndex(file, definition);
      this.nodeIndexes.set(nodeId, { repository: index, file, remotePath: null });
      return index;
    }
    const baiduBindingId = definition.type === 'baidu' && config.connectionId && config.rootPath
      ? baiduNodeId(config.connectionId, config.rootPath)
      : null;
    const cachedBaidu = baiduBindingId && join(this.nodeIndexCacheRoot, `${baiduBindingId}.sqlite`);
    const hasBaiduCache = Boolean(cachedBaidu && existsSync(cachedBaidu));
    if (existingOnly && definition.type === 'folder'
      && (!config.root || (!existsSync(this.#folderIndexCache(config.root))
        && !existsSync(join(config.root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME))))) return null;
    if (existingOnly && !definition.enabled && !hasBaiduCache) return null;
    const cachedOnly = existingOnly && hasBaiduCache;
    const node = definition.type === 'folder' ? this.createIoNode(nodeId) : null;
    const status = cachedOnly ? { state: 'ready', root: config.rootPath }
      : definition.type === 'baidu' ? await this.#probeNodeStatus(nodeId) : await node.status();
    const useCachedBaidu = hasBaiduCache && (cachedOnly || status.state !== 'ready');
    if (!useCachedBaidu && status.state !== 'ready') {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        status.error || `节点尚未就绪：${status.state}`,
        { nodeId, state: status.state },
      );
    }

    let file;
    let index;
    let remotePath = null;
    let rootIdentity = null;
    if (definition.type === 'folder') {
      const { root } = config;
      rootIdentity = await duplicateRootIdentity(root);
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
      const root = status.root || config.rootPath;
      const directoryId = `directory-${fileId(config.connectionId, config.rootPath)}`;
      const alternateBaiduId = root === config.rootPath && (
        nodeId === directoryId ? baiduBindingId : nodeId === baiduBindingId ? directoryId : null
      );
      remotePath = posix.join(root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME);
      if (!useCachedBaidu && (!existsSync(file) || !this.repository.getStateMeta(`cloud-index:${file}`))) {
        const restore = () => this.#restoreBaiduIndex(this.createIoNode(nodeId), remotePath, file, definition, root, alternateBaiduId);
        const inventoryRoot = this.directoryScopes.get(nodeId)?.rootId ?? nodeId;
        // Restoring a saved snapshot inside an automatic scan is part of that scan.
        const restored = this.directoryRuns.get(inventoryRoot)?.activities
          ? await restore() : await this.#withBackgroundTask('restore', nodeId, '检查并下载网盘数据库', restore);
        if (!restored && existingOnly && !existsSync(file)) return null;
      }
      index = await this.#openInitializedIndex(file, definition, { baiduRootPath: root, alternateBaiduId });
    }

    if (!index.getNodeDatabase(nodeId).exists) {
      index.copyNodeIndexFrom(this.repository, nodeId);
    }
    this.nodeIndexes.set(nodeId, { repository: index, file, remotePath, rootIdentity });
    if (!remotePath) this.repository.deleteNodeIndex(nodeId);
    return index;
  }

  async #persistNodeIndex(nodeId, setStep) {
    const mounted = this.nodeIndexes.get(nodeId);
    if (!mounted) return;
    if (!mounted.remotePath) {
      await this.#writeBackFolderIndex(nodeId, mounted, setStep);
      this.repository.setStateMeta(`local-index:${mounted.file}`, 'completed');
      this.repository.setStateMeta(`local-index-error:${mounted.file}`, '');
      return;
    }
    mounted.repository.checkpoint();
    const key = `cloud-index:${mounted.file}`;
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'cubby-index-upload-'));
    try {
      const snapshot = join(temporaryRoot, NODE_INDEX_FILENAME);
      await copyFile(mounted.file, snapshot);
      setStep('检查网盘节点');
      const node = this.createIoNode(nodeId);
      const status = await node.status();
      if (status.state !== 'ready') {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, `节点尚未就绪：${status.state}`);
      }
      const directory = posix.dirname(mounted.remotePath);
      setStep('查找网盘回传目录');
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
        setStep('创建网盘回传目录');
        await node.mkdir(status.root, NODE_INDEX_DIRECTORY);
      }
      setStep('上传节点数据库');
      try {
        await node.importFile(snapshot, mounted.remotePath, {
          overwrite: true,
          onProgress: ({ phase }) => {
            if (phase === 'creating') setStep('在网盘保存节点数据库');
            if (phase === 'verifying') setStep('校验网盘中的节点数据库');
          },
        });
      } catch (error) {
        const { providerCode, providerDetails } = error.details || {};
        if (providerCode !== 'BAIDU_VERIFY_FAILED'
          || providerDetails?.checks?.size !== true
          || providerDetails?.checks?.md5 !== false) throw error;

        // 百度返回的 MD5 可能与实际文件内容不符。只对节点数据库回读校验。
        setStep('下载网盘副本复核内容');
        const downloaded = join(temporaryRoot, 'verify.sqlite');
        const signal = AbortSignal.timeout(CLOUD_INDEX_VERIFY_TIMEOUT_MS);
        try {
          await node.exportFile(mounted.remotePath, downloaded, { verify: false, signal });
        } catch (downloadError) {
          if (!signal.aborted) throw downloadError;
          const timeout = new Error('下载网盘副本超时', { cause: downloadError });
          timeout.code = 'DOWNLOAD_TIMEOUT';
          throw timeout;
        }
        setStep('比对网盘副本和本机数据库');
        if (await contentDigest(downloaded) !== await contentDigest(snapshot)) {
          const mismatch = new Error('下载的网盘副本与本机内容不一致');
          mismatch.code = 'CLOUD_INDEX_CONTENT_MISMATCH';
          throw mismatch;
        }
      }
      setStep('更新本机回传状态');
      this.repository.deleteNodeIndex(nodeId);
      this.repository.setStateMeta(key, '');
      this.repository.setStateMeta(`cloud-index-error:${mounted.file}`, '');
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  }

  async #writeBackFolderIndex(nodeId, mounted, setStep) {
    const root = this.getNodeConfig(nodeId).root;
    const assertRoot = async () => {
      const current = await duplicateRootIdentity(root);
      if (!mounted.rootIdentity || ['canonicalRoot', 'dev', 'ino'].some((key) => current[key] !== mounted.rootIdentity[key])) {
        throw localIndexTargetChanged();
      }
    };
    setStep('检查原目录');
    await assertRoot();
    const directory = join(mounted.rootIdentity.canonicalRoot, NODE_INDEX_DIRECTORY);
    const file = join(directory, NODE_INDEX_FILENAME);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const originalDirectory = await lstat(directory, { bigint: true });
    if (!originalDirectory.isDirectory()) throw localIndexTargetChanged();
    const assertDirectory = async () => {
      await assertRoot();
      const current = await lstat(directory, { bigint: true });
      if (!current.isDirectory() || current.dev !== originalDirectory.dev || current.ino !== originalDirectory.ino) {
        throw localIndexTargetChanged();
      }
    };
    const entry = async (path) => lstat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const destination = await entry(file);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const side = await entry(`${file}${suffix}`);
      if (side && (!side.isFile() || side.nlink !== 1 || !destination)) throw localIndexTargetChanged();
    }
    setStep('写回原目录数据库');
    if (destination) {
      if (!destination.isFile() || destination.nlink !== 1
        || ![nodeId, ...this.repository.getFormerNodeIds(nodeId)].includes(CalculateRepository.readStoredNodeId(file))) {
        throw localIndexTargetChanged();
      }
      await assertDirectory();
      const current = await entry(file);
      if (!current?.isFile() || current.dev !== destination.dev || current.ino !== destination.ino) throw localIndexTargetChanged();
      await backup(mounted.repository.db, file);
      return;
    }
    const staging = await mkdtemp(join(directory, '.index-'));
    const snapshot = join(staging, NODE_INDEX_FILENAME);
    try {
      await backup(mounted.repository.db, snapshot);
      await chmod(snapshot, 0o600).catch((error) => { if (!['EPERM', 'ENOTSUP', 'EINVAL'].includes(error.code)) throw error; });
      await assertDirectory();
      if (await entry(file)) throw localIndexTargetChanged();
      await rename(snapshot, file);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  #indexPublishKeys(nodeId) {
    const mounted = this.nodeIndexes.get(nodeId);
    if (!mounted) return null;
    const prefix = mounted.remotePath ? 'cloud-index'
      : this.getNode(nodeId).type === 'folder' && mounted.file === this.#folderIndexCache(this.getNodeConfig(nodeId).root)
        ? 'local-index' : null;
    return prefix ? { state: `${prefix}:${mounted.file}`, error: `${prefix}-error:${mounted.file}`, local: !mounted.remotePath } : null;
  }

  #indexPublishStatus(nodeId, keys = this.#indexPublishKeys(nodeId)) {
    return keys && (this.repository.getStateMeta(keys.state) || (keys.local ? 'pending' : null));
  }

  #indexPublishView(nodeId, stats) {
    const keys = this.#indexPublishKeys(nodeId);
    const state = this.#indexPublishStatus(nodeId, keys);
    const cloudSyncReadiness = state && state !== 'completed' ? this.#cloudSyncReadiness(nodeId, stats) : null;
    const cloudSync = cloudSyncReadiness ? state : null;
    return {
      cloudSync, cloudSyncReadiness,
      cloudSyncError: cloudSync === 'error' && cloudSyncReadiness === 'ready'
        ? JSON.parse(this.repository.getStateMeta(keys.error) || 'null') : null,
    };
  }

  #markIndexPending(nodeId) {
    const keys = this.#indexPublishKeys(nodeId);
    if (keys) {
      this.repository.setStateMeta(keys.state, 'pending');
      this.repository.setStateMeta(keys.error, '');
    }
  }

  #cloudSyncReadiness(nodeId, stats = this.#indexedFileStats(nodeId)) {
    if (!stats?.analyzedFiles) return null;
    if (this.#indexRepository(nodeId).getStateMeta('catalog_scope') !== 'direct') return 'inventory';
    if (stats.fingerprintedFiles < stats.files) return 'md5';
    if (stats.analyzedFiles < stats.analysisEligibleFiles) return 'media';
    return 'ready';
  }

  #beginBackgroundTask(type, nodeId = null, details = {}) {
    const createdAt = new Date().toISOString();
    const task = {
      id: randomUUID(), type, nodeId, nodeName: nodeId ? this.getNode(nodeId).name : null,
      state: 'pending', phase: null, current: null, progress: null, error: null,
      execution: { processId: process.pid, threadId },
      createdAt, updatedAt: createdAt, ...details,
    };
    if (type === 'duplicates' || type === 'cleanup') {
      const scope = cleanupScope({ category: task.cleanupCategory ?? 'duplicates', nodeId, minBytes: task.minBytes });
      this.repository.setStateMeta(`cleanup-task:${scope}`, task.id);
    }
    let lastSaved = 0;
    const update = (patch, force = false) => {
      const now = Date.now();
      if (this.repository.db.isOpen === false) return;
      const stateChanged = patch.state && patch.state !== task.state;
      Object.assign(task, patch, { updatedAt: new Date(now).toISOString() });
      const active = ['pending', 'running'].includes(task.state);
      if (active) this.backgroundTasks.set(task.id, task);
      else this.backgroundTasks.delete(task.id);
      if (!force && !stateChanged && now - lastSaved < 500) return;
      this.repository.saveBackgroundTask(task, !active);
      lastSaved = now;
      if (!active) {
        this.#admitWaitingTasks();
        this.#scheduleAutomaticWork();
      }
    };
    update({}, true);
    update.id = task.id;
    return update;
  }

  #hasTaskSlot(type, taskId) {
    const quota = taskQuota(type);
    let count = 0;
    for (const task of this.backgroundTasks.values()) {
      if (task.id === taskId || this.waitingTaskSlots.has(task.id) || taskQuota(task.type) !== quota) continue;
      if (type === 'cloud_inventory' && task.type === type) return false;
      count++;
    }
    return count < TASK_LIMITS[quota];
  }

  #startInTaskSlot(type, update, phase) {
    if (!this.automaticScheduling || !Object.hasOwn(TASK_LIMITS, taskQuota(type))
      || this.#hasTaskSlot(type, update.id)) {
      update({ state: 'running' });
      return null;
    }
    update({ phase: '等待任务名额' }, true);
    return new Promise((resolve, reject) => {
      this.waitingTaskSlots.set(update.id, { type, phase, update, resolve, reject });
    });
  }

  #admitWaitingTasks() {
    if (this.directoryDiscoveriesStopped) return;
    for (const [id, { type, phase, update, resolve }] of this.waitingTaskSlots) {
      if (!this.#hasTaskSlot(type, id)) continue;
      this.waitingTaskSlots.delete(id);
      update({ state: 'running', phase });
      resolve();
    }
  }

  async #withBackgroundTask(type, nodeId, phase, work, terminal = () => ({}), details = {}) {
    const update = this.#beginBackgroundTask(type, nodeId, { ...details, phase });
    try {
      const slot = this.#startInTaskSlot(type, update, phase);
      if (slot) await slot;
      const result = await work(update);
      update({ state: 'completed', phase: null, current: null, ...terminal(result) });
      return result;
    } catch (error) {
      update({ state: 'failed', phase: null, error: error.message || '任务未完成' });
      throw error;
    }
  }

  listBackgroundTasks() {
    const work = this.repository.listBackgroundTasks().map((task) => this.backgroundTasks.get(task.id) || task);
    const transfers = this.listSyncTasks().map((task) => ({
      id: task.id, type: 'transfer', state: task.state, createdAt: task.createdAt, updatedAt: task.updatedAt,
      nodeId: task.sourceNodeId, targetNodeId: task.targetNodeId, current: task.sourcePath || null,
      phase: null, progress: null, nodeName: null, error: task.error?.message || null,
    }));
    const priority = (state) => ({ running: 0, pending: 1, draft: 3 })[state] ?? 2;
    return { tasks: [...work, ...transfers].sort((a, b) =>
      priority(a.state) - priority(b.state) || b.updatedAt.localeCompare(a.updatedAt)) };
  }

  #canPublishIndex(nodeId, retry = false) {
    const state = this.#indexPublishStatus(nodeId);
    return (state === 'pending' || (retry && state === 'error'))
      && this.#cloudSyncReadiness(nodeId) === 'ready';
  }

  async #publishWorkingIndex(nodeId, onStep, { retry = false } = {}) {
    const mounted = this.nodeIndexes.get(nodeId);
    if (!mounted) return;
    const keys = this.#indexPublishKeys(nodeId);
    if (!keys) return mounted.repository.checkpoint();
    if (!this.#canPublishIndex(nodeId, retry)) return;
    let step = '准备本机数据库副本';
    const update = this.#beginBackgroundTask('publish', nodeId);
    const report = (value) => {
      step = value;
      onStep?.(step);
      update({ state: 'running', phase: step }, true);
    };
    report(step);
    try {
      await this.#persistNodeIndex(nodeId, report);
      update({ state: 'completed', phase: null });
    } catch (error) {
      const sqliteCode = keys.local && Number.isInteger(error.errcode) ? error.errcode & 0xff : null;
      const code = [5, 6].includes(sqliteCode) ? 'LOCAL_INDEX_BUSY'
        : [3, 8, 14].includes(sqliteCode) ? 'LOCAL_INDEX_NOT_WRITABLE'
          : sqliteCode === 13 ? 'ENOSPC' : null;
      const failure = cloudSyncFailure(step, code ? { code } : error);
      update({ state: 'failed', error: `${step}：${failure.message}` });
      this.repository.setStateMeta(keys.error, JSON.stringify(failure));
      this.repository.setStateMeta(keys.state, 'error');
    }
  }

  async publishNodeIndex(nodeId, compact = false) {
    return this.#writeNodeIndex(nodeId, async () => {
      await this.#ensureNodeIndex(nodeId);
      await this.#publishWorkingIndex(nodeId, undefined, { retry: true });
      return compact ? { ok: true } : this.getNodeDatabase(nodeId);
    });
  }

  #indexRepository(nodeId) {
    return this.nodeIndexes.get(nodeId)?.repository || this.repository;
  }

  #indexedFileStats(nodeId) {
    return this.#indexRepository(nodeId).getIndexedFileStats(nodeId, this.getNodeConfig(nodeId).rootPath);
  }

  hasRunningMediaAnalysis() {
    return this.mediaAnalysisRuns.size > 0;
  }

  #findFileRepository(fileId) {
    for (const [id, mounted] of this.nodeIndexes) {
      if (!mounted.repository.getFile(fileId)) continue;
      try { this.getNode(id); return mounted.repository; } catch { /* The directory was detached. */ }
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

  #registerDirectoryScopes(rootId, entries) {
    const root = this.graph.getNode(rootId);
    const config = this.repository.getNodeConfig(rootId);
    const rootPath = config?.root || config?.rootPath;
    if (!rootPath) return entries;
    const bindings = new Map(this.graph.listNodes().filter((node) => node.type === root.type).flatMap((node) => {
      const binding = this.repository.getNodeConfig(node.id);
      if (!binding || (root.type === 'baidu' && binding.connectionId !== config.connectionId)) return [];
      return [[binding.root || binding.rootPath, node.id]];
    }));
    return entries.map((entry) => {
      const path = entry.path;
      if (typeof path !== 'string' || !path || path.split('/').some(
        (part) => !part || ['.', '..', NODE_INDEX_DIRECTORY].includes(part),
      )) return entry;
      const location = root.type === 'folder' ? join(rootPath, path) : posix.join(rootPath, path);
      const id = bindings.get(location) || `directory-${fileId(config.connectionId || root.type, location)}`;
      if (bindings.has(location)) {
        const { name, role, enabled } = this.graph.getNode(id);
        return { ...entry, id, location, label: name, role, enabled, indexStats: this.#indexedFileStats(id) };
      }
      this.directoryScopes.set(id, { rootId, path, location, name: entry.name });
      const { name, role, enabled } = this.getNode(id);
      const indexStats = this.nodeIndexes.get(id)?.repository.getIndexedFileStats(
        id, root.type === 'baidu' ? location : undefined,
      );
      return { ...entry, id, location, label: name, role, enabled, indexStats };
    });
  }

  getNode(nodeId) {
    const scope = this.directoryScopes.get(nodeId);
    if (!scope) return this.graph.getNode(nodeId);
    const root = this.graph.getNode(scope.rootId);
    const config = this.repository.getNodeConfig(scope.rootId);
    const location = root.type === 'folder' ? join(config.root, scope.path) : posix.join(config.rootPath, scope.path);
    if (location !== scope.location) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录位置已改变，请刷新目录结构');
    }
    const settings = JSON.parse(this.repository.getStateMeta(`directory-settings:${nodeId}`) || '{}');
    return { id: nodeId, type: root.type, name: settings.name || scope.name, role: settings.role || root.role, enabled: root.enabled && settings.enabled !== false, metadata: {} };
  }

  #activeDirectoryIds() {
    return [...this.directoryScopes.keys()].filter((id) => {
      try { this.getNode(id); return true; } catch { return false; }
    });
  }

  #fileSourceIds() {
    return [...this.graph.listNodes().map(({ id }) => id), ...this.#activeDirectoryIds()];
  }

  #catalogScopeOwners(ids) {
    const scopes = new Map();
    for (const id of ids) {
      const config = this.getNodeConfig(id);
      const root = config.root || config.rootPath;
      if (!root) continue;
      const namespace = config.root ? 'folder' : `baidu:${config.connectionId}`;
      if (this.#indexRepository(id).getNodeDatabase(id).exists) {
        if (!scopes.has(namespace)) scopes.set(namespace, new Map());
        scopes.get(namespace).set(root, id);
      }
    }
    return scopes;
  }

  #legacyExclusions(ids) {
    const scopes = this.#catalogScopeOwners(ids);
    const excluded = new Map();
    for (const id of ids) {
      const index = this.#indexRepository(id);
      if (index.getStateMeta('catalog_scope') === 'direct') continue;
      const config = this.getNodeConfig(id);
      const scope = scopes.get(config.root ? 'folder' : `baidu:${config.connectionId}`);
      if (!scope || scope.size < 2) continue;
      const rows = index.listFiles({ nodeId: id, kind: 'file' }).filter((file) => {
        const parent = config.root ? join(config.root, posix.dirname(file.path)) : posix.dirname(file.path);
        const owner = scope.get(parent);
        return owner && owner !== id;
      });
      if (rows.length) excluded.set(id, rows.map((file) => file.id));
    }
    return excluded;
  }

  #directoryEntries(run) {
    const entries = [];
    const queue = [...(run.branches.get('') || [])];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const entry = queue[cursor];
      entries.push(entry);
      for (const child of run.branches.get(entry.path) || []) queue.push(child);
    }
    return entries;
  }

  directoryTopologies() {
    return Object.fromEntries(this.graph.listNodes().flatMap(({ id }) => {
      const run = this.directoryRuns.get(id);
      const snapshot = run
        ? { state: 'running', entries: this.#directoryEntries(run), error: null,
          inventoryErrors: Object.fromEntries(run.inventoryErrors),
          ...(this.automaticInventory && { inventoryProgress: { ...run.progress,
            ...(run.activities && { activeDirectories: Object.fromEntries(run.activities) }),
          } }) }
        : this.directorySnapshots.get(id);
      return snapshot ? [[id, {
        ...snapshot,
        ...(this.automaticInventory && { rootIndexStats: this.#indexedFileStats(id) }),
        entries: this.#registerDirectoryScopes(id, snapshot.entries),
      }]] : [];
    }));
  }

  startAutomaticInventory() {
    if (!this.automaticInventory) return;
    if (this.automaticScheduling && this.automaticStarted) return;
    this.automaticStarted = this.automaticScheduling;
    for (const { id } of this.graph.listNodes()) {
      if (this.repository.getNodeConfig(id)) this.#requestDirectoryDiscovery(id);
    }
    this.#scheduleAutomaticWork();
  }

  stopDirectoryDiscoveries() {
    this.directoryDiscoveriesStopped = true;
    for (const { reject } of this.waitingTaskSlots.values()) reject(new Error('服务正在关闭'));
    this.waitingTaskSlots.clear();
    this.clipWorkers.close();
    this.automaticClipHandoffs.clear();
    clearTimeout(this.automaticTimer);
    this.automaticTimer = null;
    for (const run of this.directoryRuns.values()) run.resolve?.();
    this.directoryRuns.clear();
  }

  refreshDirectoryDiscovery(nodeId) {
    const node = this.graph.getNode(nodeId);
    if (node.enabled && !this.directoryRuns.has(nodeId)) this.#requestDirectoryDiscovery(nodeId);
  }

  #requestDirectoryDiscovery(nodeId, status, firstPage) {
    if (!this.automaticScheduling) return this.startDirectoryDiscovery(nodeId, status, firstPage);
    // The requested directory may wait for a slot; check access and read a fresh page when it starts.
    this.automaticInventoryRequests.add(nodeId);
    this.automaticRetryAt.delete(`inventory:${nodeId}`);
    this.#scheduleAutomaticWork();
  }

  #scheduleAutomaticWork(delay = 0) {
    if (!this.automaticStarted || this.directoryDiscoveriesStopped || !this.repository.db.isOpen) return;
    const due = Date.now() + delay;
    if (this.automaticTimer && this.automaticTimerDue <= due) return;
    clearTimeout(this.automaticTimer);
    this.automaticTimerDue = due;
    this.automaticTimer = setTimeout(() => {
      this.automaticTimer = null;
      try { this.#dispatchAutomaticWork(); }
      catch (error) { console.error('后台任务调度失败', error); }
      finally {
        // An image worker is reserved only for the very next dispatch.
        for (const session of this.automaticClipHandoffs.values()) session.release();
        this.automaticClipHandoffs.clear();
        this.#scheduleAutomaticWork(AUTO_CHECK_MS);
      }
    }, delay);
    this.automaticTimer.unref();
  }

  #dispatchAutomaticWork() {
    const active = [...this.backgroundTasks.values()];
    const slots = { ...TASK_LIMITS };
    for (const { id, type } of active) {
      if (this.waitingTaskSlots.has(id)) continue;
      const quota = taskQuota(type);
      if (Object.hasOwn(slots, quota)) slots[quota]--;
    }
    if (Object.values(slots).every((count) => count <= 0)) return;
    const roots = this.graph.listNodes().filter(({ id, enabled }) => enabled && this.repository.getNodeConfig(id));
    const rootIds = new Set(roots.map(({ id }) => id));
    const cloudRoots = new Set(roots.filter(({ type }) => type === 'baidu').map(({ id }) => id));
    for (const [id, run] of this.directoryRuns) {
      if (run.pending && !rootIds.has(id)) {
        this.directoryRuns.delete(id);
        run.resolve();
      }
    }
    for (const id of this.automaticInventoryRequests) {
      if (!rootIds.has(id)) this.automaticInventoryRequests.delete(id);
    }
    const inventory = new Set(roots.filter(({ id }) => {
      const snapshot = this.directorySnapshots.get(id);
      return this.automaticInventoryRequests.has(id) || snapshot?.state !== 'ready'
        || Object.keys(snapshot.inventoryErrors ?? {}).length > 0
        || this.#indexRepository(id).getStateMeta('catalog_scope') !== 'direct';
    }).map(({ id }) => id));
    const candidates = new Map(AUTO_STAGES.map((stage) => [stage, []]));
    const busy = new Set([...active.map(({ nodeId }) => nodeId), ...[...this.automaticJobs.values()].map(({ id }) => id)]);
    const isBusy = (id) => busy.has(id) || this.indexWriters.has(id) || this.browsedInventories.has(id)
      || this.pendingMediaRuns.has(id);
    const failedPaths = new Map();
    // Use the directory's own saved listing. A pending sibling or a different root cannot hold it back.
    for (const id of this.#fileSourceIds()) {
      const scope = this.directoryScopes.get(id);
      const rootId = scope?.rootId ?? id;
      if (!rootIds.has(rootId) || isBusy(id)) continue;
      const node = this.getNode(id);
      if (!node.enabled) continue;
      const run = this.directoryRuns.get(rootId);
      const snapshot = this.directorySnapshots.get(rootId);
      const path = scope?.path ?? '';
      if (run) {
        if (!run.saved?.has(id)) continue;
      } else {
        if (this.automaticInventoryRequests.has(rootId) || !snapshot || snapshot.state === 'error') continue;
        if (!failedPaths.has(rootId)) failedPaths.set(rootId, new Set(Object.keys(snapshot.inventoryErrors ?? {})));
        const errors = failedPaths.get(rootId);
        if (errors.has('')) continue;
        let parent = path;
        while (parent.includes('/') && !errors.has(parent)) parent = posix.dirname(parent);
        if (errors.has(parent)) continue;
      }
      const index = this.#indexRepository(id);
      const stats = this.#indexedFileStats(id);
      if (!stats || index.getStateMeta('catalog_scope') !== 'direct') {
        inventory.add(rootId);
      } else if (stats.fingerprintedFiles < stats.files) {
        candidates.get('fingerprint').push(id);
      } else {
        const nextMedia = stats.analyzedFiles < stats.analysisEligibleFiles
          && index.nextUnanalyzedMediaType(id, this.getNodeConfig(id).rootPath, node.type === 'photos');
        if (nextMedia) candidates.get(nextMedia).push(id);
        else if (this.#canPublishIndex(id)) candidates.get('publish').push(id);
      }
    }

    const canStartRoot = (id) => !this.directoryRuns.has(id) && !isBusy(id)
      && (this.automaticRetryAt.get(`inventory:${id}`) ?? 0) <= Date.now();
    const start = (id, quota) => { busy.add(id); slots[quota]--; };
    // Cloud listing stays serial and shares the inventory budget with local listing.
    if (slots.inventory > 0 && !active.some(({ id, type }) =>
      type === 'cloud_inventory' && !this.waitingTaskSlots.has(id))) {
      const first = [...inventory].find((id) => cloudRoots.has(id) && canStartRoot(id));
      if (first) {
        start(first, 'inventory');
        this.#startAutomaticDirectoryDiscovery(first);
      } else {
        for (const run of this.directoryRuns.values()) {
          if (!cloudRoots.has(run.nodeId) || !run.pending?.length) continue;
          const index = run.pending.findIndex(({ id }) => !isBusy(id));
          if (index < 0) continue;
          const [parent] = run.pending.splice(index, 1);
          start(parent.id, 'inventory');
          this.#runAutomaticDirectory(run, parent);
          break;
        }
      }
    }

    for (const stage of AUTO_STAGES) {
      const media = stage === 'image' || stage === 'video';
      const quota = media ? 'media_analysis' : stage;
      if (slots[quota] <= 0) continue;
      if (stage === 'inventory') {
        for (const id of inventory) {
          if (slots.inventory <= 0) break;
          if (cloudRoots.has(id) || !canStartRoot(id)) continue;
          start(id, 'inventory');
          this.#startAutomaticDirectoryDiscovery(id);
        }
        while (slots.inventory > 0) {
          const ready = [...this.directoryRuns.values()]
            .filter((run) => run.pending?.length && rootIds.has(run.nodeId) && !cloudRoots.has(run.nodeId))
            .sort((a, b) => a.active - b.active);
          let launched = false;
          for (const run of ready) {
            const index = run.pending.findIndex(({ id }) => !isBusy(id));
            if (index < 0) continue;
            const [parent] = run.pending.splice(index, 1);
            start(parent.id, 'inventory');
            this.#runAutomaticDirectory(run, parent);
            launched = true;
            break;
          }
          if (!launched) break;
        }
        continue;
      }
      for (const id of new Set(candidates.get(stage))) {
        if (slots[quota] <= 0) break;
        if (media && this.clipAnalyzer === DEFAULT_CLIP_ANALYZER
          && this.mediaAnalysisRuns.size >= this.clipWorkers.limit) break;
        const key = `${stage}:${id}`;
        const run = this.directoryRuns.get(this.directoryScopes.get(id)?.rootId ?? id);
        if (isBusy(id) || (run && !run.saved?.has(id))
          || (this.automaticRetryAt.get(key) ?? 0) > Date.now()) continue;
        start(id, quota);
        this.automaticJobs.set(key, { stage, id });
        this.#runAutomaticWork(stage, id).catch(() => false).then((complete) => {
          this.automaticJobs.delete(key);
          // Recheck persisted results before retrying. Avoid hot loops on offline nodes and bad files.
          if (complete) this.automaticRetryAt.delete(key);
          else this.automaticRetryAt.set(key, Date.now() + AUTO_RETRY_MS);
          this.#scheduleAutomaticWork();
        });
      }
    }
  }

  async #runAutomaticWork(stage, id) {
    if (stage === 'fingerprint') return !(await this.#fillMissingFingerprints(id)).failed;
    if (stage === 'publish') {
      await this.#writeNodeIndex(id, () => this.#publishWorkingIndex(id));
      return !this.#canPublishIndex(id);
    }
    const workerRun = {
      session: stage === 'video' ? this.automaticClipHandoffs.get(id) : null,
      keepWorker: stage === 'image',
    };
    if (stage === 'video') this.automaticClipHandoffs.delete(id);
    try {
      await this.startMediaAnalysis(id, { mediaType: stage, automatic: true }, null, workerRun);
      const analysis = await this.waitForMediaAnalysis(id, stage);
      const complete = analysis?.state === 'completed' && !analysis.failures.length;
      if (complete && stage === 'image' && workerRun.session?.canHandoff()) {
        this.automaticClipHandoffs.set(id, workerRun.session);
        workerRun.session = null;
      }
      return complete;
    } finally {
      workerRun.session?.release();
    }
  }

  #startAutomaticDirectoryDiscovery(nodeId) {
    this.automaticInventoryRequests.delete(nodeId);
    const run = this.#newDirectoryRun(nodeId);
    Object.assign(run, { nodeId, pending: [], saved: new Set(), active: 0, activities: new Map(), visited: 0, error: null });
    run.done = new Promise((resolve) => { run.resolve = resolve; });
    this.directoryRuns.set(nodeId, run);
    this.#runAutomaticDirectory(run, { id: nodeId, path: '', storagePath: '' });
  }

  #runAutomaticDirectory(run, parent) {
    const { nodeId } = run;
    const definition = this.graph.getNode(nodeId);
    const photos = definition.type === 'photos';
    const cloud = definition.type === 'baidu';
    const isCurrent = () => this.directoryRuns.get(nodeId) === run;
    const update = this.#beginBackgroundTask(cloud ? 'cloud_inventory' : 'inventory', parent.id,
      { current: parent.path || (photos ? '系统图库' : '根目录') });
    run.active++;
    const work = async () => {
      const progress = (phase, listedFiles = 0, total = null) => {
        const activity = { path: parent.path, phase, listedFiles };
        run.activities.set(parent.path, activity);
        Object.assign(run.progress, activity);
        update({
          state: 'running',
          phase: { checking: photos ? '检查系统图库权限' : '检查目录访问权限',
            listing: photos ? '读取系统图库' : '读取目录和文件信息', saving: '保存文件清单' }[phase],
          progress: { done: listedFiles, total, unit: '文件' },
        });
      };
      let listedFiles = 0;
      try {
        if (!parent.path) {
          progress('checking');
          const status = await this.#probeNodeStatus(nodeId);
          if (!isCurrent()) return;
          if (status.state !== 'ready') throw new Error(status.error || '节点目录不可访问');
          run.node = this.createIoNode(nodeId);
          run.root = definition.type === 'baidu' ? status.root : '';
          parent.storagePath = run.root;
        }
        progress('listing');
        const data = await this.#readInventoryDirectory(run.node, parent, null, isCurrent, () => {
          if (++listedFiles % 100 === 0) progress('listing', listedFiles);
        });
        if (!data || !isCurrent()) return;
        const { entries, listed } = data;
        run.visited++;
        run.branches.set(parent.path, entries);
        const children = this.#registerDirectoryScopes(nodeId, entries);
        if (this.getNode(parent.id).enabled) {
          progress('saving', listedFiles, listedFiles);
          await this.#writeNodeIndex(parent.id, () =>
            this.#scanNode(parent.id, false, { listed, isCurrent }, undefined, { listingOnly: true }));
        }
        if (!isCurrent()) return;
        run.saved.add(parent.id);
        run.progress.completed++;
        update({ state: 'completed', phase: null, progress: { done: listedFiles, total: listedFiles, unit: '文件' } });
        // Discover children after the parent's database is saved, so legacy index migration cannot race a child writer.
        for (const entry of children) {
          if (this.directoryScopes.get(entry.id)?.rootId !== nodeId) continue;
          run.pending.push({ id: entry.id, path: entry.path, storagePath: posix.join(run.root, entry.path) });
          run.progress.discovered++;
        }
      } catch (cause) {
        if (!isCurrent()) return;
        const error = cause.message || '目录读取或保存失败';
        run.error ||= error;
        run.inventoryErrors.set(parent.path, error);
        update({ state: 'failed', phase: null, error });
      } finally {
        run.activities.delete(parent.path);
        if (run.progress.path === parent.path) {
          Object.assign(run.progress, run.activities.values().next().value
            ?? { path: '', phase: 'queued', listedFiles: 0 });
        }
        run.active--;
        if (!isCurrent()) {
          update({ state: 'cancelled', phase: null });
        } else if (!run.active && (!run.pending.length || !this.graph.getNode(nodeId).enabled)) {
          try {
            if (this.graph.getNode(nodeId).enabled) this.#saveDirectoryRun(nodeId, run, run.visited, run.error);
          } catch (error) {
            run.error ||= error.message || '无法保存目录结构';
            this.automaticInventoryRequests.add(nodeId);
            console.error('保存目录结构失败', error);
          } finally {
            this.directoryRuns.delete(nodeId);
            if (run.error) this.automaticRetryAt.set(`inventory:${nodeId}`, Date.now() + AUTO_RETRY_MS);
            else this.automaticRetryAt.delete(`inventory:${nodeId}`);
          }
        }
        if (!isCurrent()) run.resolve();
        this.#scheduleAutomaticWork();
      }
    };
    void work();
  }

  #newDirectoryRun(nodeId) {
    const branches = new Map();
    for (const entry of this.directorySnapshots.get(nodeId)?.entries || []) {
      if (!branches.has(entry.parentPath)) branches.set(entry.parentPath, []);
      branches.get(entry.parentPath).push(entry);
    }
    return { branches, inventoryErrors: new Map(), progress: {
      phase: 'queued', path: '', discovered: 1, completed: 0, listedFiles: 0,
    } };
  }

  async #readInventoryDirectory(node, parent, firstPage, isCurrent, onFile) {
    const children = new Map();
    const listed = [];
    for await (const entry of this.#scanDirectory(node, parent.storagePath, firstPage)) {
      if (!isCurrent()) return null;
      if (!this.#isListedChild(entry, parent.storagePath, node.type)) continue;
      if (entry.kind === 'file') onFile();
      if (this.automaticInventory) listed.push(node.type === 'folder' ? { ...entry, path: entry.name } : entry);
      if (entry.kind !== 'directory') continue;
      const path = posix.join(parent.path, entry.name);
      children.set(path, { name: entry.name, path, parentPath: parent.path });
    }
    const entries = [...children.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return { entries, listed };
  }

  #saveDirectoryRun(nodeId, run, visited, error) {
    const snapshot = {
      state: error ? (visited ? 'partial' : 'error') : 'ready',
      entries: this.#directoryEntries(run),
      error,
      ...(this.automaticInventory && {
        inventoryErrors: Object.fromEntries(run.inventoryErrors),
        inventoryProgress: { ...run.progress, phase: 'done' },
      }),
    };
    for (const [id, scope] of this.directoryScopes) {
      if (scope.rootId === nodeId) this.directoryScopes.delete(id);
    }
    this.#registerDirectoryScopes(nodeId, snapshot.entries);
    if (this.repository.db.isOpen !== false) this.repository.saveDirectoryTopology(nodeId, snapshot);
    this.directorySnapshots.set(nodeId, snapshot);
  }

  waitForDirectoryDiscovery(nodeId) {
    return this.directoryRuns.get(nodeId)?.done;
  }

  startDirectoryDiscovery(nodeId, verifiedStatus, firstPage) {
    const definition = this.graph.getNode(nodeId);
    if (this.directoryDiscoveriesStopped || !definition.enabled || this.directoryRuns.has(nodeId)) return;
    const deferredPublishes = new Set();
    const run = this.#newDirectoryRun(nodeId);
    const update = this.#beginBackgroundTask(definition.type === 'baidu' ? 'cloud_inventory' : 'inventory', nodeId,
      { phase: '等待扫描' });
    const report = (state, error = null) => update({
      state, error,
      phase: state === 'running' ? ({
        checking: definition.type === 'photos' ? '检查系统图库权限' : '检查目录访问权限',
        listing: definition.type === 'photos' ? '读取系统图库' : '读取目录和文件信息',
        saving: definition.type === 'photos' ? '保存图库清单'
          : this.automaticScheduling ? '保存文件清单' : '保存文件清单与指纹',
      })[run.progress.phase] : null,
      current: state === 'running' ? run.progress.path || (definition.type === 'photos' ? '系统图库' : '根目录') : null,
      progress: definition.type === 'photos'
        ? { done: run.progress.listedFiles, total: run.progress.completed ? run.progress.listedFiles : null, unit: '文件' }
        : { done: run.progress.completed, total: run.progress.discovered, unit: '目录' },
    });
    this.directoryRuns.set(nodeId, run);
    const isCurrent = () => this.directoryRuns.get(nodeId) === run;
    const discover = async () => {
      if (!isCurrent()) return;
      let error = null;
      let visited = 0;
      try {
        const node = this.createIoNode(nodeId);
        run.progress.phase = 'checking';
        report('running');
        const status = verifiedStatus || await this.#probeNodeStatus(nodeId);
        if (status.state !== 'ready') throw new Error(status.error || '节点目录不可访问');
        const root = node.type === 'baidu' ? status.root : '';
        const queue = [{ storagePath: root, path: '', id: nodeId }];
        for (let cursor = 0; cursor < queue.length && isCurrent(); cursor++) {
          const parent = queue[cursor];
          Object.assign(run.progress, { phase: 'listing', path: parent.path, listedFiles: 0 });
          report('running');
          let listed;
          try {
            const data = await this.#readInventoryDirectory(node, parent, cursor === 0 ? firstPage : null, isCurrent,
              () => { run.progress.listedFiles++; });
            if (!data || !isCurrent()) return;
            const { entries } = data;
            listed = data.listed;
            run.branches.set(parent.path, entries);
            visited++;
            const registered = this.automaticInventory ? this.#registerDirectoryScopes(nodeId, entries) : entries;
            for (const entry of registered) {
              queue.push({ id: entry.id, path: entry.path, storagePath: posix.join(root, entry.path) });
            }
            run.progress.discovered = queue.length;
          } catch (cause) {
            error ||= cause.message || '目录读取失败';
            if (this.automaticInventory) run.inventoryErrors.set(parent.path, cause.message || '目录读取失败');
            if (node.type === 'baidu') break;
            continue;
          }
          if (this.automaticInventory && parent.id && isCurrent()) {
            try {
              if (this.getNode(parent.id).enabled) {
                run.progress.phase = 'saving';
                report('running');
                await this.#writeNodeIndex(parent.id, async () => {
                  await this.#scanNode(parent.id, definition.type !== 'baidu', { listed, isCurrent }, undefined,
                    { listingOnly: this.automaticScheduling });
                  if (definition.type === 'baidu' && !this.automaticScheduling && isCurrent()
                    && this.#canPublishIndex(parent.id)) deferredPublishes.add(parent.id);
                });
              }
            } catch (cause) {
              // A scan or analysis already holding the writer lock owns this directory's current results.
              if (this.automaticScheduling || cause.code !== GRAPH_ERROR_CODES.NODE_IN_USE) {
                run.inventoryErrors.set(parent.path, cause.message || '无法保存文件清单');
              }
            }
          }
          if (!run.inventoryErrors.has(parent.path)) run.progress.completed++;
          report('running');
        }
      } catch (cause) {
        error = cause.message || '目录读取失败';
      }
      if (!isCurrent()) return;
      this.#saveDirectoryRun(nodeId, run, visited, error);
    };
    const work = (definition.type === 'baidu' ? this.baiduDirectoryQueue : Promise.resolve())
      .then(discover)
      .catch(() => {
        if (isCurrent()) this.directorySnapshots.set(nodeId, {
          state: 'error', entries: this.#directoryEntries(run), error: '无法保存目录结构，请重试',
        });
      })
      .finally(() => {
        if (!isCurrent()) {
          deferredPublishes.clear();
          report('cancelled');
          return;
        }
        const snapshot = this.directorySnapshots.get(nodeId);
        const failures = run.inventoryErrors.size;
        report(snapshot?.error || failures ? (run.progress.completed ? 'partial' : 'failed') : 'completed',
          snapshot?.error || (failures ? `${failures} 个目录未能保存` : null));
        this.directoryRuns.delete(nodeId);
      });
    run.done = work;
    if (definition.type === 'baidu') {
      this.baiduDirectoryQueue = work;
      if (this.automaticInventory && !this.automaticScheduling) {
        // Finish listing and saving directories before spending bandwidth on SQLite snapshots.
        const publish = this.baiduPublishQueue.then(async () => {
          await work;
          for (const id of deferredPublishes) {
            await this.baiduDirectoryQueue;
            if (this.directoryDiscoveriesStopped || !this.repository.db.isOpen) break;
            try {
              if (this.getNode(id).enabled) {
                await this.#writeNodeIndex(id, () => this.#publishWorkingIndex(id));
              }
            } catch (error) {
              if (![GRAPH_ERROR_CODES.NODE_IN_USE, GRAPH_ERROR_CODES.NODE_NOT_FOUND].includes(error.code)) {
                throw error;
              }
            }
          }
        });
        this.baiduPublishQueue = publish.catch(() => {});
        run.done = publish;
      }
    }
    return run.done;
  }

  #pruneDirectoryTopologies() {
    const ids = new Set(this.graph.listNodes().map(({ id }) => id));
    for (const collection of [this.directorySnapshots, this.directoryRuns]) {
      for (const id of collection.keys()) {
        if (ids.has(id)) continue;
        if (collection === this.directoryRuns) collection.get(id).resolve?.();
        collection.delete(id);
      }
    }
    for (const [id, scope] of this.directoryScopes) {
      if (!ids.has(scope.rootId)) this.directoryScopes.delete(id);
    }
  }

  replaceGraph(snapshot) {
    const graph = NodeGraph.from(snapshot);
    this.repository.saveGraph(graph.snapshot());
    this.graph = graph;
    this.#pruneDirectoryTopologies();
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
      if (!remaining.has(this.directoryScopes.get(id)?.rootId || id)) {
        throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, '节点索引正在使用，请稍后再删除节点');
      }
    }
    this.repository.saveGraph(draft.snapshot());
    this.graph = draft;
    this.#pruneDirectoryTopologies();
    return result;
  }

  updateNode(nodeId, patch) {
    if (this.directoryScopes.has(nodeId)) {
      const current = this.getNode(nodeId);
      if (patch.id && patch.id !== nodeId) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '子目录 ID 随目录位置绑定');
      }
      const settings = JSON.parse(this.repository.getStateMeta(`directory-settings:${nodeId}`) || '{}');
      const draft = new NodeGraph();
      draft.addNode(current);
      const updated = draft.updateNode(nodeId, patch);
      for (const key of ['name', 'role', 'enabled']) {
        if (Object.hasOwn(patch, key)) settings[key] = updated[key];
      }
      this.repository.setStateMeta(`directory-settings:${nodeId}`, JSON.stringify(settings));
      return this.getNode(nodeId);
    }
    const current = this.graph.getNode(nodeId);
    if (current.type === 'photos' && patch.id && patch.id !== nodeId) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '系统图库节点 ID 由系统确定');
    }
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
    if (node.id !== current.id) {
      this.#markIndexPending(node.id);
      const wasRunning = this.directoryRuns.has(current.id);
      const snapshot = this.directorySnapshots.get(current.id);
      if (snapshot) this.directorySnapshots.set(node.id, snapshot);
      for (const scope of this.directoryScopes.values()) {
        if (scope.rootId === current.id) scope.rootId = node.id;
      }
      this.#pruneDirectoryTopologies();
      if (wasRunning) this.#requestDirectoryDiscovery(node.id);
    }
    if (this.automaticInventory && !current.enabled && node.enabled) this.#requestDirectoryDiscovery(node.id);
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
          appName: config.appName || null,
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
    const nodesByConnection = new Map();
    for (const { id, name, type } of this.graph.listNodes()) {
      if (type !== 'baidu') continue;
      const config = this.repository.getNodeConfig(id);
      if (!config?.connectionId) continue;
      const nodes = nodesByConnection.get(config.connectionId) || [];
      nodes.push({ id, name, path: config.rootPath });
      nodesByConnection.set(config.connectionId, nodes);
    }
    return this.repository.listBaiduConnections().map((connection) => ({
      ...connection,
      nodes: nodesByConnection.get(connection.id) || [],
    }));
  }

  async listMountedVolumes() {
    const { supported, volumes } = await listMountedVolumes();
    const folderNodes = this.graph.listNodes().filter(({ type }) => type === 'folder')
      .map(({ id, name }) => ({ id, name, path: this.repository.getNodeConfig(id)?.root }));
    return {
      supported,
      volumes: volumes.map((volume) => ({
        ...volume,
        nodes: folderNodes.filter(({ path }) => path === volume.path || path?.startsWith(`${volume.path}${sep}`)),
      })),
    };
  }

  baiduAuthorizationStatus() {
    const defaultAppName = this.baiduOAuthConfig?.appName?.trim() || null;
    let redirectUri;
    try {
      redirectUri = this.#validatedBaiduCallback();
    } catch (error) {
      return {
        configured: false,
        callbackOrigin: null,
        defaultAppName,
        error: error.message,
        tunnel: this.#baiduTunnelStatus(),
      };
    }
    return {
      configured: Boolean(this.baiduOAuthConfig?.appKey?.trim()
        && this.baiduOAuthConfig?.secretKey?.trim()),
      callbackOrigin: new URL(redirectUri).origin,
      defaultAppName,
      error: null,
      tunnel: this.#baiduTunnelStatus(),
    };
  }

  getBaiduConnection(connectionId) {
    const connection = this.repository.getBaiduConnection(connectionId);
    if (!connection) throw new Error('百度授权连接不存在');
    return connection;
  }

  #validateBaiduAppName(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || [...name].length > 80 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '请输入百度开放平台应用名称（1–80 字）');
    }
    return name;
  }

  setBaiduConnectionAppName(connectionId, value) {
    this.getBaiduConnection(connectionId);
    return this.repository.setBaiduConnectionAppName(connectionId, this.#validateBaiduAppName(value));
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
      const inputAppName = inputAppKey ? input?.appName : this.baiduOAuthConfig?.appName;
      const appName = inputAppName == null ? null : this.#validateBaiduAppName(inputAppName);
      const memory = new MemoryConfigStore();
      const validator = this.baiduProviderFactory({ store: memory });
      await validator.configure({ appKey, secretKey, redirectUri });
      this.repository.createBaiduConnection({
        id: connectionId,
        name,
        appName,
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

  #baiduRedirectUri() {
    const tunnelUrl = this.baiduTunnel?.url;
    return tunnelUrl
      ? new URL(OAUTH_CALLBACK_PATH, tunnelUrl).toString()
      : this.baiduOAuthConfig?.redirectUri;
  }

  #baiduTunnelStatus() {
    return {
      running: Boolean(this.baiduTunnel?.url),
      url: this.baiduTunnel?.url ?? null,
    };
  }

  async startBaiduCallbackTunnel() {
    if (this.baiduTunnel?.url) return this.baiduAuthorizationStatus();
    if (!(await this.ngrokTunnel.isAvailable())) {
      throw ngrokError(NGROK_ERROR_CODES.NOT_INSTALLED, '未检测到 ngrok，请先安装');
    }
    const tunnel = await this.ngrokTunnel.start();
    this.baiduTunnel = tunnel;
    return this.baiduAuthorizationStatus();
  }

  async installBaiduCallbackTunnel() {
    await this.ngrokTunnel.install();
    return { installed: await this.ngrokTunnel.isAvailable() };
  }

  stopBaiduCallbackTunnel() {
    this.baiduTunnel?.stop?.();
    this.baiduTunnel = null;
  }

  #validatedBaiduCallback() {
    const redirectUri = String(this.#baiduRedirectUri() || '').trim();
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
    if (this.automaticInventory) {
      for (const node of this.graph.listNodes()) {
        if (node.type === 'baidu' && this.repository.getNodeConfig(node.id)?.connectionId === pending.id) {
          this.#requestDirectoryDiscovery(node.id);
        }
      }
    }
    return this.getBaiduConnection(pending.id);
  }

  deleteBaiduConnection(connectionId) {
    const usedBy = this.graph.snapshot().nodes.filter(
      (node) => node.type === 'baidu'
        && this.repository.getNodeConfig(node.id)?.connectionId === connectionId,
    );
    if (usedBy.length) {
      throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, `该授权连接仍被 ${usedBy.length} 个节点使用`);
    }
    if (!this.repository.deleteBaiduConnection(connectionId)) {
      throw new Error('百度授权连接不存在');
    }
  }

  async createManagedNode(definition, config) {
    let managedDefinition = definition;
    let persistedConfig = config;
    let status;
    let firstDirectoryPage;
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
      } else if (definition?.type === 'photos') {
        managedDefinition = { ...definition, id: SYSTEM_PHOTOS_ID, name: SYSTEM_PHOTOS_NAME, role: 'source' };
        persistedConfig = { systemLibrary: true };
        status = await this.systemPhotosStatus();
        if (status.state !== 'ready') throw new Error(status.error);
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
        firstDirectoryPage = await candidate.list(status.root, { start: 0, limit: 200 });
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
      this.#requestDirectoryDiscovery(existing.id, status, firstDirectoryPage);
      return { node: existing, status, reused: true };
    }

    const node = this.mutateGraph((graph) => graph.addNode(managedDefinition));
    this.directoryScopes.delete(node.id);
    try {
      this.repository.setNodeConfig(node.id, persistedConfig);
    } catch (error) {
      this.mutateGraph((graph) => graph.removeNode(node.id, { cascade: true }));
      throw error;
    }
    this.#requestDirectoryDiscovery(node.id, status, firstDirectoryPage);
    return { node, status };
  }

  getNodeConfig(nodeId) {
    const node = this.getNode(nodeId);
    const scope = this.directoryScopes.get(nodeId);
    if (scope) return node.type === 'folder' ? { root: scope.location } : {
      connectionId: this.repository.getNodeConfig(scope.rootId).connectionId,
      rootPath: scope.location,
    };
    return this.repository.getNodeConfig(nodeId) || {};
  }

  setNodeConfig(nodeId, config) {
    this.graph.getNode(nodeId);
    this.#assertIndexIdle(nodeId);
    this.nodeIndexes.get(nodeId)?.repository.close();
    this.nodeIndexes.delete(nodeId);
    this.directoryRuns.get(nodeId)?.resolve?.();
    this.directoryRuns.delete(nodeId);
    this.directorySnapshots.delete(nodeId);
    for (const [id, scope] of this.directoryScopes) {
      if (scope.rootId === nodeId) this.directoryScopes.delete(id);
    }
    this.repository.deleteDirectoryTopology(nodeId);
    return this.repository.setNodeConfig(nodeId, config);
  }

  createIoNode(nodeId) {
    const definition = this.getNode(nodeId);
    const config = this.getNodeConfig(nodeId);
    if (definition.type === 'folder' && this.directoryScopes.has(nodeId)
      && existsSync(config.root) && realpathSync(config.root) !== config.root) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '子目录位置已改变，请刷新目录结构');
    }
    const dependencies = definition.type === 'baidu'
      ? {
          provider: this.#connectionProvider(config.connectionId, config.rootPath),
        }
      : definition.type === 'photos' ? { photosBridge: this.photosBridge } : {};
    return this.registry.create({ ...definition, config }, dependencies);
  }

  systemPhotosStatus(authorize = false) {
    return this.registry.create({
      id: SYSTEM_PHOTOS_ID, type: 'photos', name: SYSTEM_PHOTOS_NAME, role: 'source',
    }, { photosBridge: this.photosBridge }).status(authorize);
  }

  async #probeNodeStatus(nodeId) {
    const definition = this.getNode(nodeId);
    let node;
    try {
      node = this.createIoNode(nodeId);
      return await node.status();
    } catch (error) {
      const code = error.details?.providerCode || error.code;
      const descriptor = node?.descriptor() || {
        id: definition.id, type: definition.type, name: definition.name, role: definition.role,
      };
      if (code === 'BAIDU_PATH_OUTSIDE_APP') {
        return { ...descriptor, state: 'directory_unauthorized', error: '当前百度授权不包含此目录，请重新授权并勾选该目录' };
      }
      if (code === 'BAIDU_NOT_AUTHORIZED') {
        return { ...descriptor, state: 'unauthorized', error: '百度网盘授权不可用，请重新授权' };
      }
      if (code === 'BAIDU_NETWORK') {
        return { ...descriptor, state: 'offline', error: '暂时无法连接百度网盘' };
      }
      return { ...descriptor, state: 'error', error: '无法检查节点连接，请刷新重试' };
    }
  }

  async nodeStatus(nodeId) {
    const status = await this.#probeNodeStatus(nodeId);
    const config = this.getNodeConfig(nodeId);
    let indexStats = null;
    try {
      indexStats = this.#indexedFileStats(nodeId);
      if (!indexStats && status.type === 'folder' && status.state === 'ready' && config.root) {
        const file = join(config.root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME);
        if (existsSync(file)) indexStats = CalculateRepository.readIndexedFileStats(file, nodeId);
      }
      if (!indexStats && status.type === 'baidu' && config.connectionId && config.rootPath) {
        const cache = join(this.nodeIndexCacheRoot, `${baiduNodeId(config.connectionId, config.rootPath)}.sqlite`);
        if (existsSync(cache)) indexStats = CalculateRepository.readIndexedFileStats(cache, nodeId, config.rootPath);
      }
      if (!indexStats && status.type === 'photos') {
        const file = join(this.nodeIndexCacheRoot, `${SYSTEM_PHOTOS_ID}.sqlite`);
        if (existsSync(file)) indexStats = CalculateRepository.readIndexedFileStats(file, nodeId);
      }
    } catch {
      // An unavailable local index should not hide the node's connection state.
    }
    return { ...status, root: status.root || config.root || config.rootPath, indexStats };
  }

  async listNodeContent(nodeId, path = null, { saveInventory = false } = {}) {
    const sourceConfig = this.getNodeConfig(nodeId);
    const node = this.createIoNode(nodeId);
    const status = await node.status();
    if (status.state !== 'ready') {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        status.error || `节点尚未就绪：${status.state}`,
        { nodeId, state: status.state },
      );
    }
    const root = node.type === 'baidu' ? status.root : '';
    const currentPath = node.type === 'baidu' ? posix.resolve(root, path || root)
      : posix.normalize(path || '.').replace(/\/$/, '').replace(/^\.$/, '');
    const openedAt = Date.now();
    const listed = await node.list(currentPath);
    let entries = saveInventory
      ? await Array.fromAsync(this.#scanDirectory(node, currentPath, listed))
      : Array.isArray(listed) ? listed : listed.entries;
    const content = {
      nodeId,
      root: Array.isArray(listed) ? root : listed.root,
      path: Array.isArray(listed) ? currentPath : listed.path,
      hasMore: !saveInventory && !Array.isArray(listed) && Boolean(listed.hasMore),
      entries: this.#contentEntries(node, entries || []),
    };
    if (!saveInventory) return content;

    try {
      const assertSourceUnchanged = () => {
        const current = this.getNodeConfig(nodeId);
        if (['root', 'rootPath', 'connectionId'].some((key) => sourceConfig[key] !== current[key])) {
          throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录位置已改变，请重新读取');
        }
      };
      assertSourceUnchanged();
      const scope = this.directoryScopes.get(nodeId);
      const rootId = scope?.rootId ?? nodeId;
      const relative = node.type === 'baidu' ? posix.relative(root, currentPath) : currentPath;
      const directory = posix.join(scope?.path || '.', relative || '.').replace(/^\.$/, '');
      const targetId = !relative ? nodeId : this.#registerDirectoryScopes(rootId, [{
        path: directory, name: posix.basename(directory),
      }])[0].id;
      if (!targetId) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '无法确定清单所属目录');
      const directEntries = (rows) => rows.filter((entry) => this.#isListedChild(entry, currentPath, node.type))
        .map((entry) => node.type === 'folder' ? { ...entry, path: entry.name } : entry);
      const inventory = await this.#writeWhenIndexIdle(targetId, async () => {
        assertSourceUnchanged();
        const targetConfig = this.getNodeConfig(targetId);
        if (node.type === 'baidu' ? targetConfig.rootPath !== currentPath
          : node.type === 'folder' && targetConfig.root !== join(sourceConfig.root, relative)) {
          throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录位置已改变，请重新读取');
        }
        if (!this.getNode(targetId).enabled) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '该目录已停用');
        const savedAt = Date.parse(this.#indexRepository(targetId).getNodeDatabase(targetId).updatedAt);
        if (savedAt >= openedAt) {
          entries = await Array.fromAsync(this.#scanDirectory(node, currentPath));
          assertSourceUnchanged();
          content.entries = this.#contentEntries(node, entries);
        }
        const rows = directEntries(entries);
        await this.#scanNode(targetId, node.type === 'photos', { listed: rows, isCurrent: () => true }, undefined, { listingOnly: true });
        this.#applyBrowsedDirectory(rootId, directory, rows);
        return this.getNodeDatabase(targetId);
      });
      if (this.automaticInventory && !this.automaticScheduling && node.type === 'folder'
        && inventory.indexStats?.fingerprintedFiles < inventory.indexStats?.files) {
        void this.#completeBrowsedFingerprints(targetId, inventory.scanId, directEntries(entries));
      }
      return { ...content, inventory };
    } catch (error) {
      return { ...content, inventoryError: error.message || '无法保存文件清单' };
    }
  }

  #contentEntries(node, rows, cached = false) {
    return rows.filter((entry) => entry.name !== NODE_INDEX_DIRECTORY
      && (node.type !== 'folder' || !isMacVolumeMetadataPath(entry.path))).map((entry) => {
      const type = entry.kind === 'file' && entry.metadata?.appleDouble !== true
        ? entry.mediaType || mediaType(entry.path) : null;
      const { id, name, path, kind, size, modifiedAt, md5 } = entry;
      return { id, name, path, kind, size, modifiedAt, md5, mediaType: type,
        analysisEligible: Boolean(type) && size <= MAX_MEDIA_ANALYSIS_BYTES,
        thumbnailUrl: !cached && type && node.type === 'baidu' ? this.#rememberBaiduThumbnail(node.id, entry) : null };
    });
  }

  #browsedDirectory(nodeId, type, root, path) {
    const scope = this.directoryScopes.get(nodeId);
    const rootId = scope?.rootId ?? nodeId;
    const relative = type === 'baidu' ? posix.relative(root, path) : path;
    if (type === 'folder' && isMacVolumeMetadataPath(relative)) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, 'macOS 系统目录不纳入节点文件清单');
    }
    if (relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative)
      || relative.split('/').includes(NODE_INDEX_DIRECTORY) || (type === 'photos' && relative)) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录不在节点范围内');
    }
    const directory = posix.join(scope?.path || '.', relative || '.').replace(/^\.$/, '');
    const targetId = relative ? this.#registerDirectoryScopes(rootId, [{
      path: directory, name: posix.basename(directory),
    }])[0]?.id : nodeId;
    if (!targetId) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '无法确定清单所属目录');
    return { rootId, relative, directory, targetId };
  }

  async #openLocalPanelIndex(nodeId) {
    if (this.nodeIndexes.has(nodeId)) return this.#indexRepository(nodeId);
    const { type } = this.getNode(nodeId);
    const { connectionId, rootPath } = this.getNodeConfig(nodeId);
    if (type === 'baidu' && (!connectionId || !rootPath
      || !existsSync(join(this.nodeIndexCacheRoot, `${baiduNodeId(connectionId, rootPath)}.sqlite`)))) {
      return this.#indexRepository(nodeId);
    }
    return await this.#ensureNodeIndex(nodeId, true).catch(() => null) || this.#indexRepository(nodeId);
  }

  async getNodeContentIndex(nodeId, paths) {
    return this.#withIndexOperation(nodeId, async () => {
      const repository = await this.#openLocalPanelIndex(nodeId);
      const state = repository.getNodeDatabase(nodeId);
      const indexStats = this.#indexedFileStats(nodeId);
      const config = this.getNodeConfig(nodeId);
      const overrides = this.#mediaTagEdits().overrides;
      const { summary, pendingMediaTypes } = repository.getNodePanelSummary(nodeId,
        config.rootPath ? `${config.rootPath.replace(/\/+$/, '')}/` : '', this.getNode(nodeId).type === 'photos', overrides);
      const ids = paths.map((path) => fileId(nodeId, path));
      const compute = repository.getNodeComputeIndex(nodeId, overrides, ids);
      const isRootMedia = this.#rootMediaFilter(nodeId);
      return { nodeId, ...state, indexStats, summary, pendingMediaTypes, ...this.#indexPublishView(nodeId, indexStats),
        models: [], files: ids.flatMap((id) => {
          const file = repository.getFile(id);
          return file?.nodeId === nodeId ? [{ ...file, metadata: {}, analysisEligible: isRootMedia(file) && file.size <= MAX_MEDIA_ANALYSIS_BYTES,
            index: compute.files[id] || { clipModels: [], clipVectors: 0, tags: [] } }] : [];
        }) };
    });
  }

  async listNodeContentPage(nodeId, path, { start, limit, saveInventory, cachedOnly = false }) {
    const config = this.getNodeConfig(nodeId);
    const { type } = this.getNode(nodeId);
    const root = type === 'baidu' ? config.rootPath : '';
    if (type === 'baidu' && !root) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '请先配置网盘目录');
    const currentPath = type === 'baidu' ? posix.resolve(root, path || root)
      : posix.normalize(path || '.').replace(/\/$/, '').replace(/^\.$/, '');
    const openedAt = Date.now();
    let node;
    let first;
    const options = { start, limit: type === 'baidu' ? limit + 1 : limit, exclude: NODE_INDEX_DIRECTORY };
    try {
      if (cachedOnly) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '本机文件清单不可用');
      node = this.createIoNode(nodeId);
      if (!this.getNode(nodeId).enabled) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '该目录已停用');
      const status = await node.status();
      if (status.state !== 'ready') throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, status.error || '目录不可用');
      first = await node.list(currentPath, options);
    } catch (error) {
      const { relative, targetId } = this.#browsedDirectory(nodeId, type, root, currentPath);
      const cached = await this.#withIndexOperation(targetId, async () => {
        const index = await this.#openLocalPanelIndex(targetId);
        if (!index.getNodeDatabase(targetId).exists) return null;
        const prefix = type === 'baidu' ? `${currentPath.replace(/\/+$/, '')}/` : '';
        return index.listDirectFilePage(targetId, prefix, start, limit + 1, type === 'photos');
      }).catch(() => null);
      if (!cached) throw error;
      const rows = cached.slice(0, limit).map((entry) => type === 'folder' && relative
        ? { ...entry, path: posix.join(relative, entry.path) } : entry);
      return { nodeId, root, path: currentPath, start, inventoryNodeId: targetId, cached: true,
        nextStart: cached.length > limit ? start + limit : null, entries: this.#contentEntries({ id: nodeId, type }, rows, true) };
    }
    const target = this.#browsedDirectory(nodeId, type, root, currentPath);
    const rows = first.entries.slice(0, limit);
    const hasMore = first.entries.length > limit || first.hasMore;
    if (hasMore && !rows.length) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录分页未推进，请刷新目录');
    if (saveInventory && start === 0 && !this.browsedInventories.has(target.targetId)) {
      const taskType = this.automaticScheduling && type === 'baidu' ? 'cloud_inventory' : 'inventory';
      const phase = '读取目录清单';
      const update = this.#beginBackgroundTask(taskType, target.targetId, { phase });
      this.browsedInventories.set(target.targetId, update.id);
      const slot = this.#startInTaskSlot(taskType, update, phase);
      void (slot ?? Promise.resolve()).then(yieldToServer).then(() => {
        return this.#saveContentPages(node, currentPath, config, openedAt, target, first, options.limit, update);
      }).then(() => update({ state: 'completed', phase: null }),
        (error) => update({ state: 'failed', phase: null, error: error.message || '清单保存失败' }))
        .finally(() => this.browsedInventories.delete(target.targetId));
    }
    return { nodeId, root, path: currentPath, start, inventoryNodeId: target.targetId,
      inventoryTaskId: saveInventory ? this.browsedInventories.get(target.targetId) : undefined,
      nextStart: hasMore ? start + rows.length : null, entries: this.#contentEntries(node, rows) };
  }

  async #saveContentPages(node, path, config, openedAt, target, first, limit, update) {
    const { rootId, directory, relative, targetId } = target;
    const isCurrent = () => !this.directoryDiscoveriesStopped && this.repository.db.isOpen;
    const assertSource = () => {
      const source = this.getNodeConfig(node.id);
      const current = this.getNodeConfig(targetId);
      if (!['root', 'rootPath', 'connectionId'].every((key) => config[key] === source[key])
        || (node.type === 'folder' && current.root !== join(config.root, relative))
        || (node.type === 'baidu' && current.rootPath !== path) || !this.getNode(targetId).enabled) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录位置已改变或已停用，请重新读取');
      }
    };
    const rows = [];
    const seen = new Set();
    let page = first;
    let start = 0;
    for (;;) {
      if (!isCurrent()) return;
      for (const entry of page.entries) {
        if (seen.has(entry.path)) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录分页结果重复，请刷新目录');
        seen.add(entry.path);
        if (this.#isListedChild(entry, path, node.type)) {
          rows.push(node.type === 'folder' ? { ...entry, path: entry.name } : entry);
        }
      }
      start += page.entries.length;
      update({ progress: { done: rows.length, total: null, unit: '项' } });
      if (!page.hasMore && !(node.type === 'baidu' && page.entries.length === limit)) break;
      if (!page.entries.length) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录分页未推进，请刷新目录');
      await yieldToServer();
      limit = node.type === 'photos' ? 1000 : 200;
      page = first.readPage ? await first.readPage(start, limit) : await node.list(path, { start, limit });
    }
    if (!isCurrent()) return;
    assertSource();
    const index = await this.#openLocalPanelIndex(targetId);
    if (!isCurrent()) return;
    const saved = index.getNodeDatabase(targetId);
    if (Date.parse(saved.updatedAt) >= openedAt) return;
    if (saved.exists && index.getStateMeta('catalog_scope') === 'direct'
      && this.#matchesSavedListing(index, targetId, rows, node.type)) {
      if (this.directoryRuns.get(rootId)?.inventoryErrors.has(directory)
        || this.directorySnapshots.get(rootId)?.inventoryErrors?.[directory]) {
        this.#applyBrowsedDirectory(rootId, directory, rows);
      }
      return;
    }

    let scanId;
    if (this.indexWriters.has(targetId)) update({ phase: '等待保存目录清单' });
    await this.#writeWhenIndexIdle(targetId, async () => {
      if (!isCurrent()) return;
      assertSource();
      const savedAt = Date.parse(this.#indexRepository(targetId).getNodeDatabase(targetId).updatedAt);
      // Keep the newer snapshot if another scan finished while the directory pages were being read.
      if (savedAt >= openedAt) return;
      update({ phase: '保存目录清单' });
      await this.#scanNode(targetId, false, { listed: rows, isCurrent }, undefined, { listingOnly: true });
      if (!isCurrent()) return;
      this.#applyBrowsedDirectory(rootId, directory, rows);
      update({ progress: { done: rows.length, total: rows.length, unit: '项' } }, true);
      if (this.automaticInventory && !this.automaticScheduling && node.type === 'folder') {
        const stats = this.#indexedFileStats(targetId);
        if (stats?.fingerprintedFiles < stats?.files) scanId = this.#indexRepository(targetId).getNodeDatabase(targetId).scanId;
      }
    });
    if (scanId) void this.#completeBrowsedFingerprints(targetId, scanId, rows);
  }

  #matchesSavedListing(index, nodeId, rows, type) {
    const previous = new Map(index.listFiles({ nodeId }).map((file) => [file.path, file]));
    return rows.length === previous.size && rows.every((entry) => {
      const old = previous.get(entry.path);
      if (!old || old.kind !== entry.kind || old.name !== entry.name) return false;
      if (entry.kind === 'directory') return true;
      const media = entry.kind === 'file' && !(type === 'folder' && old.metadata.appleDouble === true)
        ? entry.mediaType || mediaType(entry.path) : null;
      return (type === 'photos' || old.size === Number(entry.size || 0)) && old.modifiedAt === (entry.modifiedAt || null)
        && old.mediaType === media && (!entry.md5 || old.md5 === entry.md5)
        && (!entry.contentHash || old.contentHash === entry.contentHash)
        && (type !== 'baidu' || String(old.metadata.fs_id) === String(entry.raw?.fs_id));
    });
  }

  #applyBrowsedDirectory(rootId, directory, entries) {
    const children = entries.filter(({ kind }) => kind === 'directory').map(({ name }) => ({
      name, path: posix.join(directory, name), parentPath: directory,
    }));
    const run = this.directoryRuns.get(rootId);
    const snapshot = this.directorySnapshots.get(rootId);
    const branches = run ? new Map(run.branches) : new Map();
    for (const entry of run ? [] : snapshot?.entries || []) {
      if (!branches.has(entry.parentPath)) branches.set(entry.parentPath, []);
      branches.get(entry.parentPath).push(entry);
    }
    const replace = (map) => {
      const keep = new Set(children.map(({ path }) => path));
      const removed = (map.get(directory) || []).filter(({ path }) => !keep.has(path));
      for (const key of map.keys()) {
        if (removed.some(({ path }) => key === path || key.startsWith(`${path}/`))) map.delete(key);
      }
      map.set(directory, children);
    };
    replace(branches);
    if (run) {
      replace(run.branches);
      const previousError = run.inventoryErrors.get(directory);
      run.inventoryErrors.delete(directory);
      if (previousError && run.error === previousError) run.error = run.inventoryErrors.values().next().value ?? null;
    }
    const inventoryErrors = { ...snapshot?.inventoryErrors };
    const previousError = inventoryErrors[directory];
    delete inventoryErrors[directory];
    const error = previousError && snapshot?.error === previousError
      ? Object.values(inventoryErrors)[0] ?? null : snapshot?.error ?? null;
    const next = {
      ...snapshot,
      state: previousError && !error && !Object.keys(inventoryErrors).length ? 'ready' : snapshot?.state ?? 'ready',
      error, inventoryErrors,
      entries: this.#directoryEntries({ branches }),
    };
    this.repository.saveDirectoryTopology(rootId, next);
    this.directorySnapshots.set(rootId, next);
  }

  async #completeBrowsedFingerprints(nodeId, scanId, listed) {
    await yieldToServer();
    try {
      await this.#writeWhenIndexIdle(nodeId, async () => {
        if (this.directoryDiscoveriesStopped || !this.repository.db.isOpen
          || this.#indexRepository(nodeId).getNodeDatabase(nodeId).scanId !== scanId) return;
        await this.#withBackgroundTask('fingerprint', nodeId, '补齐 MD5', async (update) => {
          const total = listed.filter(({ kind }) => kind === 'file').length;
          await this.#scanNode(nodeId, false, {
            listed, isCurrent: () => !this.directoryDiscoveriesStopped, verifyFingerprints: true,
          }, (done) => update({ progress: { done, total, unit: '文件' } }));
        });
      });
    } catch { /* The background task records the error; the saved listing is still available. */ }
  }

  async #fillMissingFingerprints(nodeId) {
    const node = this.createIoNode(nodeId);
    const phase = node.type === 'baidu' ? '读取网盘文件 MD5' : '计算文件 MD5';
    return this.#writeNodeIndex(nodeId, () => this.#withBackgroundTask('fingerprint', nodeId, phase, async (update) => {
      const index = await this.#ensureNodeIndex(nodeId);
      const status = await this.#probeNodeStatus(nodeId);
      if (status.state !== 'ready') throw new Error(status.error || `节点尚未就绪：${status.state}`);
      const root = node.type === 'baidu' ? status.root : '';
      const files = index.listFiles({ nodeId, kind: 'file' }).filter((file) => (
        !file.md5?.trim() && this.#isListedChild(file, root, node.type)
      ));
      let done = 0;
      let failed = 0;
      let firstError;
      const report = (current) => update({ current, progress: { done, total: files.length, unit: '文件' } });
      report(null);
      const temporaryRoot = node.type === 'photos' && files.length
        ? await mkdtemp(join(tmpdir(), 'cubby-photos-md5-')) : null;
      const cloudEntries = new Map();
      if (node.type === 'baidu' && files.length) {
        for await (const entry of this.#scanDirectory(node, root)) {
          if (this.directoryDiscoveriesStopped) throw new Error('服务正在关闭，MD5 尚未完成');
          if (this.#isListedChild(entry, root, node.type)) cloudEntries.set(entry.path, entry);
        }
      }
      try {
        for (const file of files) {
          if (this.directoryDiscoveriesStopped) throw new Error('服务正在关闭，MD5 尚未完成');
          report(file.name);
          try {
            let md5, contentHash;
            if (node.type === 'photos') {
              const path = await node.prepareOriginal(file, join(temporaryRoot, file.id), false);
              try {
                const hash = createHash('md5');
                for await (const chunk of createReadStream(path)) hash.update(chunk);
                md5 = hash.digest('hex');
                index.savePhotoOriginalSize(nodeId, file.id, (await lstat(path)).size);
              } finally {
                await rm(path, { force: true });
              }
            } else if (node.type === 'baidu') {
              const entry = cloudEntries.get(file.path);
              if (!entry || entry.kind !== 'file' || entry.size !== file.size || entry.modifiedAt !== file.modifiedAt
                || String(entry.raw?.fs_id) !== String(file.metadata.fs_id)) {
                throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录内容已变化，请刷新清单后重试 MD5');
              }
              md5 = entry.md5 || entry.raw?.content_md5;
              if (!md5 && entry.raw?.fs_id) ({ md5 } = await node.fingerprint(file.path, { entry }));
            } else {
              await this.#assertFingerprintSource(node, file);
              ({ md5, contentHash } = await node.fingerprint(file.path));
              await this.#assertFingerprintSource(node, file);
            }
            if (!md5?.trim()) throw new Error('未获取到文件 MD5');
            this.#markIndexPending(nodeId);
            index.saveFileFingerprint(nodeId, file.id, md5, contentHash);
            done++;
          } catch (error) {
            if (error.code === GRAPH_ERROR_CODES.INVALID_NODE || error.code === 'IO_NODE_NOT_FOUND') {
              this.#requestDirectoryDiscovery(this.directoryScopes.get(nodeId)?.rootId ?? nodeId);
              throw error;
            }
            failed++;
            firstError ??= `${file.name}：${error.message || '无法获取 MD5'}`;
          }
          report(file.name);
        }
        return { done, failed, firstError };
      } finally {
        if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
      }
    }, ({ done, failed, firstError }) => failed ? {
      state: done ? 'partial' : 'failed', error: `${failed} 个文件失败，${firstError}`,
    } : {}));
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
    if (entry?.nodeId !== nodeId || this.getNode(nodeId).type !== 'baidu') return null;
    return this.#fetchThumbnail(entry.url);
  }

  async #fetchThumbnail(url, signal) {
    if (!url) return null;
    try {
      const timeout = AbortSignal.timeout(6000);
      const response = await this.thumbnailFetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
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
    if (node.type === 'photos' && path && this.getNode(nodeId).enabled) {
      const worker = this.thumbnailWorkers.shift();
      const pending = worker.then(() => node.thumbnail(path)).catch(() => null);
      this.thumbnailWorkers.push(pending);
      return pending;
    }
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

  async resolveCleanupFileLocation(nodeId, fileId) {
    let definition;
    try { definition = this.getNode(nodeId); } catch { throw duplicateConflict('存储节点已不可用'); }
    if (definition.type !== 'folder' || !definition.enabled) throw duplicateConflict('此文件不在可用的本地文件夹中');
    try {
      return await this.#withIndexOperation(nodeId, async () => {
        const repository = await this.#ensureNodeIndex(nodeId, true);
        const file = repository?.getFile(fileId);
        if (file?.nodeId !== nodeId || file.kind !== 'file') throw duplicateConflict('文件清单记录已失效，请重新检查');
        const { absolute } = await this.createIoNode(nodeId).resolveReadableFile(file.path);
        return absolute;
      });
    } catch (error) {
      if (error.code === 'DUPLICATE_CLEANUP_CONFLICT') throw error;
      throw duplicateConflict('文件或文件夹已不可访问，请确认磁盘仍已连接');
    }
  }

  async revealCleanupFile(nodeId, fileId) {
    if (process.platform !== 'darwin') throw duplicateConflict('当前系统不支持在 Finder 中打开文件夹');
    const absolute = await this.resolveCleanupFileLocation(nodeId, fileId);
    try {
      await execFileAsync('/usr/bin/open', ['-R', absolute]);
    } catch {
      throw duplicateConflict('无法在 Finder 中打开此文件夹');
    }
    return { ok: true };
  }

  async configureNode(nodeId, input) {
    const definition = this.graph.getNode(nodeId);
    if (definition.type === 'folder') {
      this.setNodeConfig(nodeId, input);
      const status = await this.createIoNode(nodeId).status();
      if (this.automaticInventory && status.state === 'ready') this.#requestDirectoryDiscovery(nodeId, status);
      return status;
    }
    if (definition.type === 'photos') throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '系统图库由 macOS 管理');
    throw new Error('百度节点目录不可直接改写，请重新创建节点并选择授权目录');
  }

  async scanNode(nodeId, { persist = true } = {}) {
    return this.#trackManualScan(nodeId, persist);
  }

  #trackManualScan(nodeId, persist, after = null) {
    this.#assertIndexIdle(nodeId);
    const provider = this.getNode(nodeId).type;
    const type = provider === 'baidu' ? 'cloud_inventory' : 'inventory';
    return this.#withBackgroundTask(type, nodeId, provider === 'photos' ? '读取系统图库' : '读取目录和文件信息',
      (update) => this.#writeNodeIndex(nodeId, async () => {
        const files = await this.#scanNode(nodeId, persist, null, (done) =>
          update({ progress: { done, total: null, unit: '文件' } }));
        const done = files.filter((file) => file.kind === 'file').length;
        update({ progress: { done, total: done, unit: '文件' } }, true);
        return after ? after() : files;
      }));
  }

  async *#scanDirectory(node, path, firstPage = null) {
    if (node.type !== 'baidu') {
      yield* firstPage ?? await node.list(path);
      return;
    }
    const limit = 200;
    const seen = new Set();
    for (let start = 0; ;) {
      const { entries, hasMore } = start === 0 && firstPage
        ? firstPage : await node.list(path, { start, limit });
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

  #isListedChild(child, scanRoot, type) {
    if (type === 'photos') return !scanRoot && child.kind === 'file' && /^[A-Za-z0-9_-]{1,512}$/.test(child.path);
    return Boolean(child.name && !['.', '..', NODE_INDEX_DIRECTORY].includes(child.name)
      && (type !== 'folder' || !isMacVolumeMetadataPath(child.path))
      && !child.name.includes('/') && child.path === posix.join(scanRoot, child.name));
  }

  async #scanNode(nodeId, persist, discovery = null, onProgress, { listingOnly = false } = {}) {
    const node = this.createIoNode(nodeId);
    const index = await this.#ensureNodeIndex(nodeId);
    const status = discovery ? { state: 'ready', root: this.getNodeConfig(nodeId).rootPath } : await node.status();
    if (status.state !== 'ready') {
      throw graphError(
        GRAPH_ERROR_CODES.INVALID_NODE,
        status.error || `节点尚未就绪：${status.state}`,
        { nodeId, state: status.state },
      );
    }
    const scanRoot = node.type === 'baidu' ? status.root : '';
    const scope = this.directoryScopes.get(nodeId);
    if (scope && !index.getNodeDatabase(nodeId).exists) {
      const ancestor = await this.#ensureNodeIndex(scope.rootId, true);
      if (ancestor) this.#copyLegacyDirectory(ancestor, scope.rootId, nodeId, index, scope.path);
    }
    const previous = new Map(index.listFiles({ nodeId }).map((file) => [file.path, file]));
    const entries = [];
    let scanned = 0;
    for await (const child of discovery?.listed ?? this.#scanDirectory(node, scanRoot)) {
      if (discovery && !discovery.isCurrent()) return [];
      if (!this.#isListedChild(child, scanRoot, node.type)) continue;
      const normalized = {
        id: fileId(nodeId, child.path),
        path: child.path,
        name: child.name,
        kind: child.kind,
        size: Number(child.size || 0),
        modifiedAt: child.modifiedAt || null,
        md5: child.md5 || null,
        contentHash: child.contentHash || null,
        mediaType: child.kind === 'file' ? child.mediaType || mediaType(child.path) : null,
        metadata: child.raw || {},
      };
      if (node.type === 'photos') {
        const old = previous.get(child.path);
        if (old?.metadata.sizeKnown === true && old.modifiedAt === normalized.modifiedAt) {
          normalized.size = old.size;
          normalized.metadata = { ...normalized.metadata, sizeKnown: true };
        }
        if (old?.md5 && old.modifiedAt === normalized.modifiedAt) normalized.md5 = old.md5;
      }
      if (node.type === 'folder' && normalized.kind === 'file' && isAppleDoublePath(child.path)) {
        const old = previous.get(child.path);
        const saved = old?.size === normalized.size && old.modifiedAt === normalized.modifiedAt
          ? old.metadata.appleDouble : undefined;
        const appleDouble = saved ?? await readAppleDouble(status.root || this.getNodeConfig(nodeId).root, normalized);
        if (appleDouble !== null) normalized.metadata = { ...normalized.metadata, appleDouble };
        if (appleDouble === true) normalized.mediaType = null;
      }
      if (child.kind === 'file' && node.type !== 'baidu' && node.supports('fingerprint')) {
        const old = previous.get(child.path);
        if (discovery && old?.md5 && old.contentHash && normalized.modifiedAt
          && old.size === normalized.size && old.modifiedAt === normalized.modifiedAt) {
          normalized.md5 = old.md5;
          normalized.contentHash = old.contentHash;
        } else if (!listingOnly) {
          if (discovery?.verifyFingerprints) {
            await this.#assertFingerprintSource(node, normalized);
          }
          const fingerprint = await node.fingerprint(child.path);
          if (discovery?.verifyFingerprints) await this.#assertFingerprintSource(node, normalized);
          normalized.md5 = fingerprint.md5 || normalized.md5;
          normalized.contentHash = fingerprint.contentHash || null;
        }
      }
      if (child.kind === 'file' && listingOnly && !normalized.md5) {
        const old = previous.get(child.path);
        if (old?.md5 && old.size === normalized.size && old.modifiedAt === normalized.modifiedAt
          && (node.type !== 'baidu' || String(old.metadata.fs_id) === String(normalized.metadata.fs_id))) {
          normalized.md5 = old.md5;
          normalized.contentHash = old.contentHash;
        }
      }
      entries.push(normalized);
      if (onProgress && child.kind === 'file') onProgress(++scanned);
    }
    if (discovery && !discovery.isCurrent()) return [];
    if (index.getStateMeta('catalog_scope') === 'direct' && index.getNodeDatabase(nodeId).exists
      && entries.length === previous.size
      && entries.every((file) => {
        const old = previous.get(file.path);
        if (!old || old.kind !== file.kind || old.name !== file.name) return false;
        // Writing a child's .cubby directory can change its parent's directory entry metadata.
        return file.kind === 'directory' || (['size', 'modifiedAt', 'md5', 'contentHash', 'mediaType']
          .every((key) => old[key] === file[key]) && old.metadata.appleDouble === file.metadata.appleDouble
          && (node.type !== 'baidu' || String(old.metadata.fs_id) === String(file.metadata.fs_id)));
      })) {
      if (persist) {
        await this.#publishWorkingIndex(nodeId);
      }
      return [...previous.values()];
    }
    await this.#preserveLegacyDescendants(nodeId, index, scanRoot, Boolean(discovery));
    if (discovery && !discovery.isCurrent()) return [];
    this.#markIndexPending(nodeId);
    const changedMedia = entries.flatMap((file) => {
      const old = previous.get(file.path);
      return old?.mediaType && (['kind', 'size', 'modifiedAt', 'mediaType'].some((key) => old[key] !== file[key])
        || (node.type === 'baidu' && String(old.metadata.fs_id) !== String(file.metadata.fs_id))
        || ['md5', 'contentHash'].some((key) => old[key] !== file[key]
          && (node.type === 'baidu' || old[key] != null))) ? [old.id] : [];
    });
    const files = index.upsertFiles(nodeId, entries, randomUUID(), {
      catalogScope: 'direct', invalidateMedia: changedMedia,
    });
    if (persist) {
      await this.#publishWorkingIndex(nodeId);
    }
    return files;
  }

  async #assertFingerprintSource(node, entry) {
    const current = await node.stat(entry.path);
    if (current.kind !== 'file' || current.size !== entry.size || current.modifiedAt !== entry.modifiedAt) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '目录内容已变化，请刷新清单后重试 MD5');
    }
    return current;
  }

  #copyLegacyDirectory(source, sourceId, targetId, target, directory) {
    const cloud = this.getNode(sourceId).type === 'baidu';
    const parent = cloud ? posix.join(this.getNodeConfig(sourceId).rootPath, directory) : directory;
    if (!source.listFiles({ nodeId: sourceId }).some(({ path }) => posix.dirname(path) === parent)) return;
    const copied = target.copyNodeIndexFrom(source, sourceId, {
      targetId,
      mapFile: (row) => {
        if (posix.dirname(row.path) !== parent || row.name === NODE_INDEX_DIRECTORY) return null;
        const path = cloud ? row.path : posix.basename(row.path);
        return { id: fileId(targetId, path), path };
      },
    });
    if (copied) this.#markIndexPending(targetId);
  }

  async #preserveLegacyDescendants(nodeId, index, scanRoot, inDiscovery = false) {
    const prefix = scanRoot ? `${scanRoot.replace(/\/$/, '')}/` : '';
    const nested = new Set(index.listFiles({ nodeId }).flatMap(({ path, kind }) => {
      if (!path.startsWith(prefix) || kind !== 'file') return [];
      const parent = posix.dirname(path.slice(prefix.length));
      return parent === '.' ? [] : [parent];
    }));
    if (!nested.size) return;
    const rootId = this.directoryScopes.get(nodeId)?.rootId || nodeId;
    // With automatic scheduling, this writer must release its lock before a queued directory can run.
    if (!inDiscovery && !this.automaticScheduling) await (this.waitForDirectoryDiscovery(rootId) || this.startDirectoryDiscovery(rootId));
    const backups = join(this.nodeIndexCacheRoot, 'legacy-backups');
    await mkdir(backups, { recursive: true, mode: 0o700 });
    index.checkpoint();
    await copyFile(this.nodeIndexes.get(nodeId).file, join(backups, `${nodeId}-${randomUUID()}.sqlite`));
    for (const path of nested) {
      const scope = this.directoryScopes.get(nodeId);
      const relative = scope ? posix.join(scope.path, path) : path;
      const [entry] = this.#registerDirectoryScopes(scope?.rootId || nodeId, [{ path: relative, name: posix.basename(path) }]);
      if (!entry.id) continue;
      await this.#writeNodeIndex(entry.id, async () => {
        const status = await this.#probeNodeStatus(entry.id);
        if (status.type === 'folder' && status.state === 'offline' && !existsSync(entry.location)) return;
        const target = await this.#ensureNodeIndex(entry.id);
        if (!target.getNodeDatabase(entry.id).exists) {
          this.#copyLegacyDirectory(index, nodeId, entry.id, target, path);
        }
        target.checkpoint();
      });
    }
  }

  listFiles(filters) {
    if (filters?.nodeId) {
      return this.#indexRepository(filters.nodeId).listFiles(filters);
    }
    const files = [];
    const ids = this.#fileSourceIds();
    const exclusions = this.#legacyExclusions(ids);
    for (const id of ids) {
      const excluded = new Set(exclusions.get(id));
      files.push(...this.#indexRepository(id).listFiles({
        ...filters,
        nodeId: id,
      }).filter((file) => !excluded.has(file.id)));
    }
    return files.sort((left, right) => (
      left.nodeId.localeCompare(right.nodeId) || left.path.localeCompare(right.path)
    ));
  }

  async #catalogSources(refresh) {
    const nodes = this.#fileSourceIds().map((id) => this.getNode(id));
    // Load existing per-node snapshots without scanning source files.
    const sources = await Promise.all(nodes.map(async ({ id, name, type }) => {
      let status = 'unindexed';
      const config = this.getNodeConfig(id);
      const cachedBaidu = config.connectionId && config.rootPath
        && existsSync(join(this.nodeIndexCacheRoot, `${baiduNodeId(config.connectionId, config.rootPath)}.sqlite`));
      if (!this.nodeIndexes.has(id) && (!this.directoryScopes.has(id) || config.root || cachedBaidu)) {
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
      return {
        id, name, type, status, repository,
        location: config.root || config.rootPath,
        namespace: type === 'photos' ? type : config.root ? 'folder' : `baidu:${config.connectionId}`,
      };
    }));
    const currentIds = new Set(this.#fileSourceIds());
    for (const id of this.catalogIndexAttempts.keys()) {
      if (!currentIds.has(id)) this.catalogIndexAttempts.delete(id);
    }
    const excluded = this.#legacyExclusions([...currentIds]);
    const active = sources.filter(({ id }) => currentIds.has(id));
    // macOS AppleDouble sidecar files (._…) are metadata, not media; keep them out of the catalog.
    const appleDouble = await this.#indexedAppleDoubleIds(active.filter(({ type }) => type === 'folder')
      .map(({ id, location, repository }) => ({ id, root: location, repository })));
    const nodePaths = this.#catalogNodePaths(active);
    return active.map((source) => ({
      ...source,
      nodePath: nodePaths.get(source.id),
      excludedIds: [...(excluded.get(source.id) || []), ...(appleDouble.ids.get(source.id) ?? [])],
    }));
  }

  #catalogNodePaths(sources) {
    const locations = new Map();
    for (const source of sources) {
      if (!source.location) continue;
      if (!locations.has(source.namespace)) locations.set(source.namespace, new Map());
      locations.get(source.namespace).set(source.location, source);
    }
    return new Map(sources.map(({ id, name, location, namespace }) => {
      const segments = [name];
      let length = 1;
      if (location) {
        const siblings = locations.get(namespace);
        for (let child = location, parent = posix.dirname(child); parent !== child;
          child = parent, parent = posix.dirname(child)) {
          const ancestor = siblings.get(parent);
          segments.push(ancestor?.name ?? posix.basename(parent));
          if (ancestor) length = segments.length;
        }
      }
      return [id, segments.slice(0, length).reverse().join(' / ')];
    }));
  }

  #catalogSubtree(sources, nodeId) {
    if (!nodeId) return sources;
    const selected = sources.find(({ id }) => id === nodeId);
    if (!selected) return [];
    // Directory databases are independent; use a path boundary within the same storage namespace.
    const prefix = selected.location && `${selected.location.replace(/\/+$/, '')}/`;
    return sources.filter(({ id, namespace, location }) => id === nodeId
      || (prefix && namespace === selected.namespace && location?.startsWith(prefix)));
  }

  #mediaTagEdits() {
    const data = JSON.parse(this.repository.getStateMeta(MEDIA_TAG_EDITS) || '{}');
    return { names: new Set(data.names), overrides: new Map(data.overrides) };
  }

  #mediaTagList(sources, { names, overrides }) {
    const displayName = (original) => overrides.has(original) ? overrides.get(original) : original;
    const counts = new Map([...names].map((name) => [name, 0]));
    for (const original of BUILT_IN_MEDIA_TAGS) {
      const name = displayName(original);
      if (name !== null) counts.set(name, 0);
    }
    for (const { id, repository, excludedIds } of sources) {
      let currentFile;
      const seen = new Set();
      const excluded = new Set(excludedIds);
      for (const { fileId, name: original } of repository.mediaTagAssignments(id)) {
        if (excluded.has(fileId)) continue;
        if (fileId !== currentFile) {
          currentFile = fileId;
          seen.clear();
        }
        const name = displayName(original);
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
      if ((BUILT_IN_MEDIA_TAGS.has(name) || allNames.get(name) > 0) && !edits.overrides.has(name)) {
        edits.overrides.set(name, next);
      }
    }
    this.repository.setStateMeta(MEDIA_TAG_EDITS, JSON.stringify({
      names: [...edits.names], overrides: [...edits.overrides],
    }));
    return this.#mediaTagList(sources, edits);
  }

  #withCatalogAnalysis(files, sources) {
    if (!files.length) return files;
    const byNode = new Map(sources.map((source) => [source.id, source]));
    const groups = new Map();
    for (const file of files) {
      if (!file.mediaType) continue;
      const ids = groups.get(file.nodeId) ?? [];
      ids.push(file.id);
      groups.set(file.nodeId, ids);
    }
    const { overrides } = this.#mediaTagEdits();
    const summaries = new Map([...groups].map(([id, ids]) => [
      id, this.#indexRepository(id).catalogAnalysis(ids, overrides),
    ]));
    return files.map((file) => {
      const summary = summaries.get(file.nodeId)?.get(file.id);
      return {
        ...file,
        nodePath: byNode.get(file.nodeId)?.nodePath,
        ...(['photos', 'baidu'].includes(byNode.get(file.nodeId)?.type) ? { sourceType: byNode.get(file.nodeId).type } : {}),
        clipVectors: summary?.clipVectors ?? 0,
        clipModels: summary?.clipModels ?? [],
        tags: [...(summary?.tags ?? [])],
      };
    });
  }

  async browseCatalog({ nodeId, mediaType, tag, limit, offset, refresh }) {
    const name = tag == null ? null : mediaTagName(tag);
    const sources = await this.#catalogSources(refresh);
    let rawTags = null;
    if (name !== null) {
      const { overrides } = this.#mediaTagEdits();
      rawTags = [...overrides].filter(([, displayed]) => displayed === name).map(([original]) => original);
      if (!overrides.has(name)) rawTags.push(name);
    }
    const files = [];
    let total = 0;
    let skip = offset;
    for (const source of this.#catalogSubtree(sources, nodeId)) {
      const page = source.repository.catalogFiles({
        nodeId: source.id, mediaType, rawTags, limit: limit - files.length, offset: skip, excludedIds: source.excludedIds,
      });
      total += page.total;
      skip = Math.max(0, skip - page.total);
      files.push(...page.files);
    }
    return { files: this.#withCatalogAnalysis(files, sources), total, nodes: sources.map(({ id, name, status }) => ({ id, name, status })) };
  }

  async cachedCleanup(options) {
    const cached = this.repository.cleanupCachePage(cleanupScope(options), options.offset, options.limit);
    if (!cached) return {
      checkedAt: null, offset: 0, total: 0, files: [],
      nodes: (await this.duplicateNodes()).map((node) => ({ ...node, status: 'indexed' })),
    };
    const types = new Map(cached.nodes.map(({ id, type }) => [id, type]));
    return {
      ...cached,
      files: this.#withCatalogAnalysis(cached.files, cached.nodes).map(({ indexedAt, ...file }) => ({
        ...file, deleteVersion: cleanupVersion({ ...file, indexedAt }),
        deleteUnavailable: singleDeleteAvailability(types.get(file.nodeId)),
        canReveal: process.platform === 'darwin' && types.get(file.nodeId) === 'folder',
      })),
    };
  }

  cleanupCheckStatus(options) {
    const id = this.repository.getStateMeta(`cleanup-task:${cleanupScope(options)}`);
    return id ? this.backgroundTasks.get(id) || this.repository.getBackgroundTask(id) : null;
  }

  startCleanupCheck(options) {
    const pending = options.category === 'duplicates'
      ? this.refreshDuplicates(options.nodeId)
      : this.#startCleanupRefresh(options);
    // The request only starts the check. Its outcome is recorded in the background task.
    void pending.catch(() => {});
    return this.cleanupCheckStatus(options);
  }

  runtimeEnvironmentStatus() {
    return {
      variant: CLIP_VARIANT,
      platform: process.platform,
      customPython: process.env.VISION_CLIP_PYTHON || null,
      report: this.runtimeEnvironmentReport ?? null,
      checking: Boolean(this.runtimeEnvironmentCheck),
      task: this.clipEnvironmentInstall,
    };
  }

  #checkRuntimeEnvironment() {
    return this.runtimeEnvironmentCheck ??= checkRuntimeEnvironment({
      python: this.clipWorkers.command, cwd: CLIP_ROOT, variant: CLIP_VARIANT,
      customPython: Boolean(process.env.VISION_CLIP_PYTHON),
    }).then((report) => {
      this.runtimeEnvironmentReport = report;
      return report;
    }).finally(() => { this.runtimeEnvironmentCheck = null; });
  }

  async runRuntimeEnvironmentCheck() {
    if (!['pending', 'running'].includes(this.clipEnvironmentInstall?.state)) {
      await this.#checkRuntimeEnvironment();
    }
    return this.runtimeEnvironmentStatus();
  }

  installClipEnvironment() {
    const status = this.runtimeEnvironmentStatus();
    const running = this.clipEnvironmentInstall;
    if (status.checking || ['pending', 'running'].includes(running?.state)) return status;
    const checks = status.report?.checks;
    if (checks?.inference.state === 'ready') return status;
    if (checks?.pythonBootstrap?.state === 'missing') {
      throw graphError('PYTHON_SETUP_REQUIRED', '请先安装 Python 3.10–3.13（推荐 3.12），再检查环境');
    }
    if (status.customPython && checks && (checks.python.state !== 'ready' || checks.dependencies.state !== 'ready')) {
      throw graphError('PYTHON_SETUP_REQUIRED', '请先修复指定的 Python 及其依赖，再检查环境');
    }
    if (!CLIP_MODEL_VARIANTS.has(`chinese-clip-vit-b16-${CLIP_VARIANT}`)) {
      throw graphError('INVALID_CLIP_VARIANT', `不支持模型版本 ${CLIP_VARIANT}，可用版本：int8、fp32`);
    }
    const update = this.#beginBackgroundTask('environment', null, { phase: '初始化算法环境' });
    update({ state: 'running', current: null });
    const task = this.backgroundTasks.get(update.id);
    this.clipEnvironmentInstall = task;
    this.runtimeEnvironmentReport = null;
    const setup = join(CLIP_ROOT, 'scripts', 'setup.sh');
    const repairModel = checks && ['vision', 'text', 'tokenizer', 'inference'].some((key) => checks[key].state === 'error');
    const child = spawn('bash', [setup, '--runtime', CLIP_VARIANT, ...(repairModel ? ['--force-model'] : [])], {
      cwd: CLIP_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let lastLine = '';
    let lastErrorLine = '';
    const watch = (stream, isError) => {
      let buffer = '';
      const report = (lines) => {
        const marker = 'CUBBY_SETUP_PHASE:';
        if (!isError) {
          const phase = lines.findLast((text) => text.startsWith(marker))?.slice(marker.length);
          if (phase) update({ phase, current: null });
        }
        const line = lines.findLast((text) => text.trim() && !text.startsWith(marker))?.trim();
        if (!line) return;
        lastLine = line.slice(-500);
        if (isError) lastErrorLine = lastLine;
        update({ current: lastLine }, true);
      };
      stream.on('data', (chunk) => {
        const lines = (buffer + chunk).split(/[\r\n]+/);
        buffer = (lines.pop() ?? '').slice(-500);
        report(lines);
      });
      stream.on('end', () => report([buffer]));
    };
    watch(child.stdout, false);
    watch(child.stderr, true);
    let finished = false;
    const finish = (patch) => {
      if (finished) return;
      finished = true;
      update(patch);
    };
    child.on('error', (error) => finish({
      state: 'failed', phase: null, error: error.message || '无法启动算法环境安装脚本',
    }));
    child.on('close', async (code) => {
      if (finished) return;
      update({ phase: '验证算法环境', current: null });
      const report = await this.#checkRuntimeEnvironment();
      const failed = ['python', 'dependencies', 'vision', 'text', 'tokenizer', 'inference']
        .map((key) => report.checks[key]).find((value) => value.state !== 'ready');
      const cause = lastErrorLine || lastLine;
      const error = code !== 0 ? `算法环境安装失败（退出码 ${code}）${cause ? `：${cause}` : ''}`
        : failed ? `安装后验证未通过：${failed.detail}` : null;
      finish({ state: error ? 'failed' : 'completed', phase: null, current: null, error });
    });
    return this.runtimeEnvironmentStatus();
  }

  #startCleanupRefresh(options) {
    const scope = cleanupScope(options);
    let pending = this.cleanupRefreshes.get(scope);
    if (!pending) {
      const { category, nodeId, minBytes } = options;
      pending = this.#withBackgroundTask('cleanup', nodeId, '读取文件清单',
        (update) => this.#buildCleanupCache(scope, options, update), undefined,
        { cleanupCategory: category, ...(category === 'large' ? { minBytes } : {}) })
        .finally(() => this.cleanupRefreshes.delete(scope));
      this.cleanupRefreshes.set(scope, pending);
    }
    return pending;
  }

  async refreshCleanup(options) {
    await this.#startCleanupRefresh(options);
    return this.cachedCleanup(options);
  }

  async #buildCleanupCache(scope, { category, nodeId, minBytes }, update) {
    const snapshot = randomUUID();
    const deletionRevision = this.cleanupDeletionRevision;
    let total = 0;
    try {
      const allSources = await this.#catalogSources(true);
      const sources = nodeId ? allSources.filter(({ id }) => id === nodeId) : allSources;
      const { ids: sidecars } = await this.#indexedAppleDoubleIds(sources.filter(({ type }) => type === 'folder')
        .map(({ id, location, repository }) => ({ id, root: location, repository })));
      let checked = 0;
      const report = (current) => update({ phase: '检查候选文件', current,
        progress: { done: checked, total: sources.length, unit: '个目录' } });
      report(null);
      for (const source of sources) {
        report(source.nodePath || source.name);
        const excludedIds = [...source.excludedIds, ...(sidecars.get(source.id) ?? [])];
        let after = '';
        while (true) {
          if (this.#indexRepository(source.id) !== source.repository) throw duplicateConflict('节点清单已变化，请重新检查');
          const rows = source.repository.cleanupCandidateBatch({
            nodeId: source.id, category, minBytes, local: source.type === 'folder', excludedIds, after, limit: 512,
          });
          if (rows.length) {
            this.repository.stageCleanupCacheFiles(snapshot, rows);
            total += rows.length;
          }
          if (rows.length < 512) break;
          after = rows.at(-1).id;
          await yieldToServer();
        }
        checked++;
        report(null);
        await yieldToServer();
      }
      if (this.cleanupDeletionRevision !== deletionRevision) throw duplicateConflict('检查期间有文件被删除，请重新检查');
      const nodes = allSources.map(({ id, name, nodePath, status, type }) => ({ id, name, nodePath, status, type }));
      this.repository.publishCleanupCache(scope, snapshot, new Date().toISOString(), nodes, total);
    } catch (error) {
      this.repository.discardCleanupCacheFiles(snapshot);
      throw error;
    }
  }

  async #classifyAppleDouble(root, file) {
    this.appleDoubleChecks ??= new Map();
    const key = JSON.stringify([root, file.path, file.size, file.modifiedAt]);
    if (this.appleDoubleChecks.has(key)) return this.appleDoubleChecks.get(key);
    const status = await readAppleDouble(root, file);
    if (status !== null) {
      if (this.appleDoubleChecks.size >= 50_000) this.appleDoubleChecks.clear();
      this.appleDoubleChecks.set(key, status);
    }
    return status;
  }

  async #indexedAppleDoubleIds(sources) {
    const ids = new Map();
    let inconclusive = false;
    for (const { id, root, repository } of sources) {
      const excluded = new Set();
      const files = repository.indexedSidecars(id);
      for (let offset = 0; offset < files.length; offset += 32) {
        await Promise.all(files.slice(offset, offset + 32).map(async (file) => {
          const status = file.appleDouble === null ? await this.#classifyAppleDouble(root, file) : file.appleDouble === 1;
          if (status === true) excluded.add(file.id);
          if (status === null) inconclusive = true;
        }));
      }
      if (excluded.size) ids.set(id, excluded);
    }
    return { ids, inconclusive };
  }

  // Old snapshots already have paths and versions. Check only their potential sidecars.
  async filterCachedAppleDouble(snapshotId, nodeId = null) {
    const snapshot = this.repository.getDuplicateCache(snapshotId, nodeId);
    if (!snapshot || snapshot.appleDoubleFiltered || this.duplicateCleanupRunning) return;
    this.appleDoubleSnapshots ??= new Map();
    if ((this.appleDoubleSnapshots.get(snapshot.id) ?? 0) > Date.now()) return;
    const roots = new Map(snapshot.nodes);
    const files = this.repository.duplicateCacheSidecars(snapshot.nodeId);
    const exclude = new Set();
    let inconclusive = false;
    for (let offset = 0; offset < files.length; offset += 32) {
      await Promise.all(files.slice(offset, offset + 32).map(async (file) => {
        const root = roots.get(file.nodeId)?.root;
        if (!root) return;
        const indexed = this.#indexRepository(file.nodeId).getFile(file.id);
        const saved = indexed && cleanupVersion(file) === cleanupVersion(indexed) ? indexed.metadata.appleDouble : undefined;
        const status = saved ?? await this.#classifyAppleDouble(root, file);
        if (status === true) exclude.add(file.id);
        if (status === null) inconclusive = true;
      }));
    }
    if (this.duplicateCleanupRunning || !this.repository.getDuplicateCache(snapshot.id)) return;
    if (exclude.size) this.repository.updateDuplicateCachesAfterDeletion(exclude, randomUUID);
    const current = this.repository.getDuplicateCache(null, snapshot.nodeId);
    if (this.appleDoubleSnapshots.size >= 1024) this.appleDoubleSnapshots.clear();
    if (inconclusive) this.appleDoubleSnapshots.set(current.id, Date.now() + 30_000);
    else this.repository.markDuplicateCacheSidecarsFiltered(current);
  }

  async deleteCleanupFile({ nodeId, fileId: id, version, snapshotId, groupId }) {
    if (this.duplicateRun || this.duplicateCleanupRunning) throw duplicateConflict('正在检查或清理重复文件，请稍后再试');
    this.duplicateCleanupRunning = true;
    try {
      const node = this.getNode(nodeId);
      const unavailable = singleDeleteAvailability(node.type);
      if (unavailable) throw duplicateConflict(unavailable);
      const root = this.getNodeConfig(nodeId).root;
      if (!node.enabled || !root) throw duplicateConflict('文件夹节点未启用或不可用');
      const repository = await this.#withIndexOperation(nodeId, () => this.#ensureNodeIndex(nodeId, true));
      const identity = this.nodeIndexes.get(nodeId)?.rootIdentity;
      const file = repository?.getFile(id);
      if (!identity || file?.kind !== 'file' || file.nodeId !== nodeId || cleanupVersion(file) !== version) {
        throw duplicateConflict('文件记录已改变，请重新检查');
      }
      if (snapshotId) {
        const snapshot = this.repository.getDuplicateCache(snapshotId);
        const group = snapshot && this.repository.getDuplicateCacheGroup(snapshot.nodeId, groupId);
        const binding = snapshot && new Map(snapshot.nodes).get(nodeId);
        if (!group?.files.some((item) => item.id === id && cleanupVersion(item) === version)
          || binding?.root !== root || binding.identity?.canonicalRoot !== identity.canonicalRoot
          || binding.identity.dev !== String(identity.dev) || binding.identity.ino !== String(identity.ino)) {
          throw duplicateConflict('检查结果已改变，请重新检查');
        }
      }
      const absolute = join(identity.canonicalRoot, file.path);
      // A legacy recursive index can also contain a file owned by a child node.
      const aliases = [{ nodeId, repository, id }];
      for (const [otherId, mounted] of this.nodeIndexes) {
        if (otherId === nodeId || !mounted.rootIdentity) continue;
        const path = relative(mounted.rootIdentity.canonicalRoot, absolute);
        if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) continue;
        const aliasId = fileId(otherId, path.split(sep).join('/'));
        if (mounted.repository.getFile(aliasId)?.kind === 'file') {
          aliases.push({ nodeId: otherId, repository: mounted.repository, id: aliasId });
        }
      }
      const withLocks = async (index, operation) => index === aliases.length ? operation()
        : this.#writeNodeIndex(aliases[index].nodeId, () => withLocks(index + 1, operation));
      return await withLocks(0, async () => {
        if (file.metadata.appleDouble || await readAppleDouble(root, file)) {
          throw duplicateConflict('这是 macOS 元数据文件，不能在存储清理中删除');
        }
        const algorithm = file.contentHash ? 'sha256' : file.md5 ? 'md5' : null;
        const checked = await verifyLocalFile(root, file.path, file.size, identity, { modifiedAt: file.modifiedAt, algorithm });
        if ((algorithm && checked[algorithm] !== (file.contentHash || file.md5))
          || cleanupVersion(repository.getFile(id) ?? {}) !== version
          || !this.getNode(nodeId).enabled || this.getNodeConfig(nodeId).root !== root) {
          throw duplicateConflict('文件或节点配置已改变，请重新检查');
        }
        await unlinkLocalFile(checked);
        this.cleanupDeletionRevision += 1;
        let warning = null;
        for (const alias of aliases) {
          try {
            alias.repository.deleteIndexedFile(alias.nodeId, alias.id);
            this.#markIndexPending(alias.nodeId);
          }
          catch (error) {
            console.error(error);
            warning = '文件已删除，但部分清单未更新。';
          }
        }
        try { this.repository.updateDuplicateCachesAfterDeletion(new Set(aliases.map(({ id }) => id)), randomUUID); }
        catch (error) {
          console.error(error);
          warning = '文件已删除，但部分清单或检查结果未更新。';
        }
        try { this.repository.removeDeletedCleanupCacheFiles(new Set(aliases.map(({ id }) => id))); }
        catch (error) {
          console.error(error);
          warning = '文件已删除，但部分清单或检查结果未更新。';
        }
        return { warning };
      });
    } catch (error) {
      if (error.code === 'DUPLICATE_CLEANUP_CONFLICT') throw error;
      throw duplicateConflict(localCleanupError(error));
    } finally {
      this.duplicateCleanupRunning = false;
    }
  }

  async searchCatalog({ query, nodeId, mediaType, match = null, limit = 60 }) {
    const sources = this.#catalogSubtree(await this.#catalogSources(false), nodeId);
    const byModel = new Map();
    if (mediaType !== 'other') for (const source of sources) {
      for (const modelId of source.repository.catalogModels({ nodeId: source.id, mediaType, excludedIds: source.excludedIds })) {
        if (!CLIP_MODEL_VARIANTS.has(modelId)) continue;
        if (!byModel.has(modelId)) byModel.set(modelId, []);
        byModel.get(modelId).push(source);
      }
    }
    const candidateLimit = Math.min(100, limit * 2);
    const models = [...byModel];
    const ranked = await Promise.all(models.map(async ([modelId, repositories]) => {
      const key = JSON.stringify([modelId, query]);
      let pending = this.queryVectors.get(key);
      if (!pending) {
        pending = Promise.resolve().then(() => this.clipQueryEncoder(query, modelId)).catch((error) => {
          this.queryVectors.delete(key);
          throw error;
        });
        this.queryVectors.set(key, pending);
        if (this.queryVectors.size > 64) this.queryVectors.delete(this.queryVectors.keys().next().value);
      }
      const vector = await pending.catch(() => null);
      if (!vector) return null;
      // Re-read the mounted repository after inference: a node may have been removed meanwhile.
      const currentIds = new Set(this.#fileSourceIds());
      const results = repositories.flatMap(({ id, excludedIds }) => currentIds.has(id)
        ? this.#indexRepository(id).searchMedia({ nodeId: id, mediaType, modelId, vector, limit: candidateLimit, excludedIds })
        : []);
      return results.filter(({ score }) => score >= CATALOG_CLIP_MIN_SCORE.get(modelId))
        .sort((a, b) => b.score - a.score || a.fileId.localeCompare(b.fileId)).slice(0, candidateLimit);
    }));

    const currentIds = new Set(this.#fileSourceIds());
    const active = sources.filter(({ id }) => currentIds.has(id));
    const { overrides } = this.#mediaTagEdits();
    const text = active.map(({ id, location, nodePath, excludedIds }) => this.#indexRepository(id).searchCatalogText({
      nodeId: id, mediaType, query, location, nodePath, tagOverrides: overrides, match,
      limit: candidateLimit, excludedIds,
    }));
    const orderText = (a, b) => b.strength - a.strength || a.name.length - b.name.length || a.id.localeCompare(b.id);
    const merged = new Map();
    const entryFor = (file) => {
      if (!merged.has(file.id)) merged.set(file.id, { file, exact: false, scores: {} });
      return merged.get(file.id);
    };
    // Fuse ranks rather than mixing cosine values with lexical match weights.
    for (const [index, { strength, ...file }] of text.flatMap(({ names }) => names).sort(orderText).entries()) {
      const hit = entryFor(file);
      hit.exact = strength === 4;
      hit.scores[strength > 1 ? 'filename' : 'path'] = (strength > 1 ? 2 : 1.1) / (60 + index);
    }
    for (const [index, { strength, ...file }] of text.flatMap(({ tags }) => tags).sort(orderText).entries()) {
      entryFor(file).scores.tag = (strength === 2 ? 1.6 : 1.2) / (60 + index);
    }
    for (const results of ranked) {
      if (!results) continue;
      for (const [index, result] of results.entries()) {
        if (!currentIds.has(result.nodeId)) continue;
        const hit = entryFor({
          id: result.fileId, nodeId: result.nodeId, name: result.name, path: result.path,
          size: result.size, modifiedAt: result.modifiedAt, mediaType: result.type,
        });
        // Quantized and full-precision variants are one signal. Use the best ranked hit.
        const score = 1 / (60 + index);
        if (score > (hit.scores.visual ?? 0)) {
          hit.scores.visual = score;
          if (result.type === 'video') hit.file.timestampS = result.timestampS;
        }
      }
    }
    const files = [...merged.values()]
      .filter(({ scores }) => !match || Object.hasOwn(scores, match))
      .map(({ file, exact, scores }) => ({
        file: { ...file, matches: Object.keys(scores) },
        exact: Number(exact),
        score: Object.values(scores).reduce((sum, score) => sum + score, 0),
      }))
      .sort((a, b) => b.exact - a.exact || b.score - a.score || a.file.id.localeCompare(b.file.id))
      .slice(0, limit)
      .map(({ file }) => file);
    const visualNodes = new Set(models.flatMap(([, entries], index) => ranked[index] ? entries.map(({ id }) => id) : []));
    return {
      files: this.#withCatalogAnalysis(files, active),
      coverage: {
        totalNodes: active.length,
        fileNodes: active.filter(({ status }) => status === 'indexed').length,
        visualNodes: active.filter(({ id }) => visualNodes.has(id)).length,
        visualUnavailable: ranked.includes(null),
      },
    };
  }

  async catalogThumbnail(fileId) {
    const file = this.#findFileRepository(fileId).getFile(fileId);
    if (!file?.mediaType || file.kind !== 'file') return null;
    const node = this.getNode(file.nodeId);
    if (!node.enabled) return null;
    if (node.type === 'baidu') {
      const url = baiduThumbnail({ raw: file.metadata });
      return url ? this.#fetchThumbnail(url) : null;
    }
    const bytes = await this.prepareLocalThumbnail(node.id, file.path);
    return bytes ? { type: 'image/jpeg', bytes } : null;
  }

  #rootMediaFilter(nodeId) {
    const { type } = this.getNode(nodeId);
    const rootPath = type === 'baidu' ? this.getNodeConfig(nodeId).rootPath : null;
    const baiduRoot = rootPath && posix.isAbsolute(rootPath) ? posix.resolve(rootPath) : null;
    return (file) => file.kind === 'file' && Boolean(file.mediaType) && (type === 'baidu'
      ? Boolean(baiduRoot) && posix.isAbsolute(file.path) && posix.dirname(file.path) === baiduRoot
      : Boolean(file.path) && !file.path.includes('/'));
  }

  getNodeDatabase(nodeId) {
    const isRootMedia = this.#rootMediaFilter(nodeId);
    const repository = this.#indexRepository(nodeId);
    const state = repository.getNodeDatabase(nodeId);
    const files = repository.listFiles({ nodeId });
    const fileRows = files.filter((file) => file.kind === 'file');
    const compute = repository.getNodeComputeIndex(nodeId, this.#mediaTagEdits().overrides);
    const indexStats = this.#indexedFileStats(nodeId);
    return {
      nodeId,
      ...state,
      indexStats,
      ...this.#indexPublishView(nodeId, indexStats),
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
        analysisEligible: isRootMedia(file) && file.size <= MAX_MEDIA_ANALYSIS_BYTES,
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
      await this.#ensureNodeIndex(nodeId, true);
      return this.getNodeDatabase(nodeId);
    });
  }

  async updateNodeDatabase(nodeId, compact = false) {
    return this.#trackManualScan(nodeId, false, async () => {
      await this.#publishWorkingIndex(nodeId);
      return compact ? { ok: true } : this.getNodeDatabase(nodeId);
    });
  }

  #hasDuplicateInventory(id, { type }, config) {
    if (this.#indexRepository(id).getNodeDatabase(id).exists) return true;
    if (this.nodeIndexes.has(id)) return false;
    if (type === 'folder' && config.root) {
      return existsSync(this.#folderIndexCache(config.root))
        || existsSync(join(config.root, NODE_INDEX_DIRECTORY, NODE_INDEX_FILENAME));
    }
    if (type === 'baidu' && config.connectionId && config.rootPath) {
      return existsSync(join(this.nodeIndexCacheRoot, `${baiduNodeId(config.connectionId, config.rootPath)}.sqlite`));
    }
    return type === 'photos' && existsSync(join(this.nodeIndexCacheRoot, `${SYSTEM_PHOTOS_ID}.sqlite`));
  }

  async duplicateNodes() {
    const sources = [];
    const ids = this.#fileSourceIds();
    for (let i = 0; i < ids.length; i += 1) {
      if (i && i % 128 === 0) await yieldToServer();
      const id = ids[i];
      let node;
      let config;
      try {
        node = this.getNode(id);
        config = this.getNodeConfig(id);
      } catch { continue; }
      const indexed = node.enabled && this.#hasDuplicateInventory(id, node, config);
      sources.push({
        id, name: node.name, indexed,
        location: config.root || config.rootPath,
        namespace: node.type === 'photos' ? 'photos' : config.root ? 'folder' : `baidu:${config.connectionId}`,
      });
    }
    const paths = this.#catalogNodePaths(sources);
    return sources.filter(({ indexed }) => indexed)
      .map(({ id, name }) => ({ id, name, nodePath: paths.get(id) }))
      .sort((a, b) => a.nodePath.localeCompare(b.nodePath, 'zh-CN'));
  }

  *#checkDuplicates(selectedNodeId = null, reportProgress = false, excludedByNode = new Map()) {
    const buckets = new Map();
    let checkedCount = 0;
    let total = 0;
    const progress = (phase, done = checkedCount, count = total) => ({
      phase, progress: { done, total: count, unit: '文件' },
    });
    const sourceIds = selectedNodeId ? [selectedNodeId] : this.#fileSourceIds().sort((a, b) => a.localeCompare(b));
    let scopes;
    const sources = [];
    for (const nodeId of sourceIds) {
      const repository = this.#indexRepository(nodeId);
      const config = this.getNodeConfig(nodeId);
      const scope = repository.getStateMeta('catalog_scope') === 'direct'
        ? null : (scopes ??= this.#catalogScopeOwners(selectedNodeId ? this.#fileSourceIds() : sourceIds))
          .get(config.root ? 'folder' : `baidu:${config.connectionId}`);
      const ownsFile = ({ path }) => {
        if (!scope || scope.size < 2) return true;
        const parent = config.root ? join(config.root, posix.dirname(path)) : posix.dirname(path);
        const owner = scope.get(parent);
        return !owner || owner === nodeId;
      };
      const excluded = excludedByNode.get(nodeId);
      sources.push({ nodeId, ownsFile, excluded, sharedScope: scope?.size > 1, count: 0 });
      if (reportProgress && sources.length % 64 === 0) yield null;
    }
    if (reportProgress) {
      for (const source of sources) {
        const { nodeId, ownsFile, sharedScope, excluded } = source;
        const repository = this.#indexRepository(nodeId);
        if (sharedScope) {
          let after = '';
          let batch;
          do {
            batch = repository.duplicateFileBatch(nodeId, after, 512, true);
          source.count += batch.filter((file) => !excluded?.has(file.id) && ownsFile(file)).length;
            after = batch.at(-1)?.path ?? after;
            if (batch.length === 512) yield null;
          } while (batch.length === 512);
        } else source.count = repository.duplicateFileCount(nodeId, excluded);
        total += source.count;
        yield null;
      }
      yield progress('比对文件指纹');
    }
    for (const { nodeId, ownsFile, count, excluded } of sources) {
      const before = checkedCount;
      let after = '';
      let batch;
      do {
        batch = this.#indexRepository(nodeId).duplicateFileBatch(nodeId, after, 512);
        for (const file of batch) {
          if (excluded?.has(file.id) || file.appleDouble || !ownsFile(file)) continue;
          const algorithm = file.contentHash ? 'sha256' : file.md5 ? 'md5' : null;
          const digest = file.contentHash || file.md5;
          if (!algorithm || !digest) continue;
          checkedCount += 1;
          const key = `${algorithm}:${digest}:${file.size}`;
          if (!buckets.has(key)) buckets.set(key, { algorithm, digest, size: file.size, files: [] });
          buckets.get(key).files.push(file);
        }
        if (batch.length) after = batch.at(-1).path;
        if (reportProgress) yield progress('比对文件指纹', checkedCount, Math.max(total, checkedCount));
      } while (batch.length === 512);
      total += checkedCount - before - count;
    }
    if (reportProgress) yield progress('整理重复组', checkedCount, checkedCount);
    const groups = [];
    let visited = 0;
    for (const group of buckets.values()) {
      if (++visited % 2048 === 0 && reportProgress) yield null;
      if (group.files.length < 2) continue;
      group.files.sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.path.localeCompare(b.path));
      groups.push({
        ...group,
        id: createHash('sha256')
          .update(`${group.algorithm}\0${group.digest}\0${group.size}`)
          .digest('hex'),
      });
    }
    return { groups, checkedCount };
  }

  listDuplicates() {
    const scan = this.#checkDuplicates();
    let step = scan.next();
    while (!step.done) step = scan.next();
    return step.value;
  }

  refreshDuplicates(nodeId = null) {
    if (this.duplicateRun) {
      if (this.duplicateRunNodeId === nodeId) return this.duplicateRun;
      throw duplicateConflict('正在检查另一个范围，请等检查完成后再试');
    }
    if (this.duplicateCleanupRunning) throw duplicateConflict('正在清理重复文件，请稍后重新检查');
    const node = nodeId ? this.getNode(nodeId) : null;
    if (node && (!node.enabled || !this.#hasDuplicateInventory(nodeId, node, this.getNodeConfig(nodeId)))) {
      throw duplicateConflict('该节点的文件清单不可用，请选择其他节点');
    }
    this.duplicateRunNodeId = nodeId;
    this.duplicateRun = this.#withBackgroundTask('duplicates', nodeId, '统计可检查文件', async (update) => {
      await yieldToServer();
      if (nodeId && !this.#indexRepository(nodeId).getNodeDatabase(nodeId).exists) {
        await this.#withIndexOperation(nodeId, () => this.#ensureNodeIndex(nodeId, true)).catch(() => null);
        if (!this.#indexRepository(nodeId).getNodeDatabase(nodeId).exists) {
          throw duplicateConflict('该节点的文件清单不可用，请选择其他节点');
        }
      }
      const nodes = new Map((nodeId ? [nodeId] : this.#fileSourceIds()).map((id) => {
        const { type, enabled } = this.getNode(id);
        return [id, { type, enabled, root: this.getNodeConfig(id).root }];
      }));
      const { ids: excluded, inconclusive } = await this.#indexedAppleDoubleIds([...nodes].flatMap(([id, node]) =>
        node.type === 'folder' ? [{ id, root: node.root, repository: this.#indexRepository(id) }] : []));
      const scan = this.#checkDuplicates(nodeId, true, excluded);
      let step = scan.next();
      while (!step.done) {
        if (step.value) update(step.value);
        await yieldToServer();
        step = scan.next();
      }
      const result = step.value;
      const folderIds = new Set();
      for (const { files } of result.groups) {
        for (const { nodeId } of files) {
          const node = nodes.get(nodeId);
          if (node?.type === 'folder' && node.enabled && node.root) folderIds.add(nodeId);
        }
      }
      for (const id of folderIds) {
        const node = nodes.get(id);
        node.identity = await duplicateRootIdentity(node.root).catch(() => null);
      }
      const byId = new Map();
      let totalFiles = 0;
      let reclaimable = 0;
      for (const group of result.groups) {
        totalFiles += group.files.length;
        reclaimable += (group.files.length - 1) * group.size;
        const unsupported = group.files.find(({ nodeId }) => nodes.get(nodeId)?.type !== 'folder');
        const cleanupUnavailable = unsupported
          ? '此组包含百度网盘或系统图库文件，暂不支持清理'
          : group.files.some(({ nodeId }) => !nodes.get(nodeId)?.enabled || !nodes.get(nodeId)?.root)
            ? '此组包含未启用或未配置的节点'
            : group.files.some(({ nodeId }) => !nodes.get(nodeId)?.identity)
              ? '此组包含无法访问的文件夹，请连接后重新检查' : null;
        byId.set(group.id, { ...group, cleanupUnavailable });
      }
      const bindings = [...folderIds].map((id) => {
        const { root, identity } = nodes.get(id);
        return [id, { root, identity: identity && {
          canonicalRoot: identity.canonicalRoot, dev: String(identity.dev), ino: String(identity.ino),
        } }];
      });
      this.repository.saveDuplicateCache({
        id: randomUUID(), nodeId, checkedAt: new Date().toISOString(), checkedCount: result.checkedCount,
        nodes: bindings, totalGroups: byId.size, totalFiles, reclaimable, appleDoubleFiltered: !inconclusive,
      }, [...byId.values()]);
      return result;
    }).finally(() => {
      this.duplicateRun = null;
      this.duplicateRunNodeId = null;
    });
    return this.duplicateRun;
  }

  duplicateProgress() {
    const task = [...this.backgroundTasks.values()].find(({ type }) => type === 'duplicates');
    return task ? { nodeId: task.nodeId, phase: task.phase, progress: task.progress } : null;
  }

  #duplicateGroupPage(group, offset, limit) {
    const nodeNames = new Map();
    return {
      id: group.id, algorithm: group.algorithm, digest: group.digest, size: group.size,
      totalFiles: group.files.length, offset, cleanupUnavailable: group.cleanupUnavailable,
      files: group.files.slice(offset, offset + limit).map((file) => {
        if (!nodeNames.has(file.nodeId)) {
          try { nodeNames.set(file.nodeId, this.getNode(file.nodeId)); }
          catch { nodeNames.set(file.nodeId, null); }
        }
        const node = nodeNames.get(file.nodeId);
        const scope = this.directoryScopes.get(file.nodeId);
        const rootName = node && scope ? this.graph.getNode(scope.rootId).name : null;
        const nodePath = rootName ? [rootName, ...scope.path.split('/').filter(Boolean)].join(' / ') : node?.name ?? null;
        return {
          id: file.id, nodeId: file.nodeId, name: file.name, path: file.path, nodeName: nodeNames.get(file.nodeId)?.name ?? null,
          nodePath, canReveal: process.platform === 'darwin' && node?.type === 'folder' && node.enabled,
          deleteVersion: cleanupVersion(file),
          deleteUnavailable: singleDeleteAvailability(nodeNames.get(file.nodeId)?.type)
            ?? (nodeNames.get(file.nodeId)?.enabled ? null : '文件夹节点未启用'),
          modifiedAt: file.modifiedAt, mediaType: file.mediaType, indexedAt: file.indexedAt,
        };
      }),
    };
  }

  duplicateResultsPage(snapshotId, offset = 0, nodeId = null, mediaType = null) {
    const snapshot = this.repository.getDuplicateCache(snapshotId, nodeId);
    if (!snapshot) return null;
    const totals = mediaType ? this.repository.duplicateCacheStats(snapshot.nodeId, mediaType) : snapshot;
    return {
      snapshotId: snapshot.id, nodeId: snapshot.nodeId, checkedAt: snapshot.checkedAt,
      mediaType, checkedCount: snapshot.checkedCount, totalGroups: totals.totalGroups,
      totalFiles: totals.totalFiles, reclaimable: totals.reclaimable, offset, pageSize: 12, groupPageSize: 5,
      groups: this.repository.duplicateCachePage(snapshot.nodeId, offset, 12, mediaType).map((group) => this.#duplicateGroupPage(group, 0, 5)),
    };
  }

  duplicateGroupPage(snapshotId, groupId, offset) {
    const snapshot = snapshotId && this.repository.getDuplicateCache(snapshotId);
    if (!snapshot) return null;
    const group = this.repository.getDuplicateCacheGroup(snapshot.nodeId, groupId);
    return group ? this.#duplicateGroupPage(group, offset, 5) : null;
  }

  async keepDuplicateBase({ snapshotId, groupId, baseId, copyCount, offset = 0, mediaType = null } = {}) {
    if (this.duplicateRun || this.duplicateCleanupRunning) throw duplicateConflict('正在检查或清理重复文件，请稍后再试');
    const snapshot = snapshotId && this.repository.getDuplicateCache(snapshotId);
    const group = snapshot ? this.repository.getDuplicateCacheGroup(snapshot.nodeId, groupId) : null;
    const base = group?.files[0];
    if (!base || base.id !== baseId || group.files.length - 1 !== copyCount) {
      throw duplicateConflict('检查结果已失效，请重新检查');
    }
    if (group.cleanupUnavailable) throw duplicateConflict(group.cleanupUnavailable);
    const bindings = new Map(snapshot.nodes);

    const nodeIds = [...new Set(group.files.map(({ nodeId }) => nodeId))];
    const withLocks = async (index, work) => index === nodeIds.length ? work()
      : this.#writeNodeIndex(nodeIds[index], async () => {
        await Promise.resolve();
        return withLocks(index + 1, work);
      });
    const rootFor = ({ nodeId }) => {
      const node = this.getNode(nodeId);
      const root = this.getNodeConfig(nodeId).root;
      if (node.type !== 'folder' || !node.enabled || !root || root !== bindings.get(nodeId)?.root) {
        throw new Error('节点或目录配置已改变，请重新检查');
      }
      return root;
    };
    const verify = async (file) => {
      const repository = this.#indexRepository(file.nodeId);
      const current = repository.getFile(file.id);
      const digest = (row) => group.algorithm === 'sha256' ? row.contentHash : row.md5;
      if (!current || current.kind !== 'file' || current.nodeId !== file.nodeId || current.path !== file.path
        || current.size !== group.size || digest(current) !== group.digest) {
        throw new Error('文件记录已改变，请重新检查');
      }
      const saved = bindings.get(file.nodeId)?.identity;
      const identity = saved && { ...saved, dev: BigInt(saved.dev), ino: BigInt(saved.ino) };
      const root = rootFor(file);
      if (current.metadata.appleDouble || await readAppleDouble(root, current)) {
        throw new Error('这是 macOS 元数据文件，不能在存储清理中删除');
      }
      const checked = await verifyDuplicateFile(root, file.path, group.size, identity);
      if (checked[group.algorithm] !== group.digest) throw new Error('文件内容已改变，请重新检查');
      return { ...checked, repository };
    };
    const describe = (file, error) => {
      let nodeName = null;
      try { nodeName = this.getNode(file.nodeId).name; } catch { /* Node no longer exists. */ }
      return { nodeName, path: file.path, message: localCleanupError(error) };
    };
    this.duplicateCleanupRunning = true;
    try {
      return await withLocks(0, async () => {
        let verifiedBase;
        try {
          verifiedBase = await verify(base);
        } catch (error) {
          const { path, message } = describe(base, error);
          throw duplicateConflict(`无法确认基准文件「${path}」：${message}。未删除任何文件。`);
        }
        const deleted = new Set();
        let stopped = null;
        for (let index = 1; index < group.files.length; index += 1) {
          const file = group.files[index];
          try {
            const copy = await verify(file);
            if (copy.sha256 !== verifiedBase.sha256) throw new Error('此文件与基准内容不同，请重新检查');
            rootFor(base);
            rootFor(file);
            await unlinkDuplicateCopy(verifiedBase, copy);
            this.cleanupDeletionRevision += 1;
            deleted.add(file.id);
            try {
              copy.repository.deleteIndexedFile(file.nodeId, file.id);
              this.#markIndexPending(file.nodeId);
            } catch (error) {
              console.error(error);
              stopped = { ...describe(file, error), message: '文件已删除，但清单未更新，请重新建立该节点的文件清单' };
              break;
            }
          } catch (error) {
            stopped = describe(file, error);
            break;
          }
        }
        if (deleted.size) {
          this.repository.updateDuplicateCachesAfterDeletion(deleted, randomUUID);
          try { this.repository.removeDeletedCleanupCacheFiles(deleted); }
          catch (error) {
            console.error(error);
            stopped ??= { nodeName: null, path: '', message: '文件已删除，但其他分类的检查结果未更新' };
          }
        }
        const updated = this.repository.getDuplicateCache(null, snapshot.nodeId);
        const totalGroups = mediaType ? this.repository.duplicateCacheStats(updated.nodeId, mediaType).totalGroups : updated.totalGroups;
        const lastOffset = Math.max(0, Math.floor((totalGroups - 1) / 12) * 12);
        return {
          deletedCount: deleted.size, remainingCount: copyCount - deleted.size, stopped,
          page: this.duplicateResultsPage(updated.id, Math.min(offset, lastOffset), null, mediaType),
        };
      });
    } finally {
      this.duplicateCleanupRunning = false;
    }
  }

  createSyncTask(input) {
    const source = this.graph.getNode(input.sourceNodeId);
    const target = this.graph.getNode(input.targetNodeId);
    if (!source.enabled || !target.enabled) throw new Error('传输任务的源节点和目标节点必须启用');
    if (input.edgeId) {
      const edge = this.graph.getEdge(input.edgeId);
      if (edge.sourceId !== source.id || edge.targetId !== target.id) {
        throw new Error('传输任务节点与连线不一致');
      }
      if (this.repository.getSyncTaskForEdge(edge.id)) {
        throw graphError(GRAPH_ERROR_CODES.EDGE_EXISTS, '这条连线已有传输任务');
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
    if (!this.#rootMediaFilter(file.nodeId)(file)) {
      throw invalidMediaAnalysis('只能分析节点根目录中的直属媒体文件');
    }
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
    if (!this.#rootMediaFilter(file.nodeId)(file)) {
      throw invalidMediaAnalysis('只能分析节点根目录中的直属媒体文件');
    }
    return this.#writeNodeIndex(file.nodeId, () => this.#withBackgroundTask('media_import', file.nodeId, '保存向量与分类标签', async (update) => {
      update({ current: file.path, progress: { done: 0, total: 1, unit: '文件' } }, true);
      this.#markIndexPending(file.nodeId);
      const result = this.saveMediaAnalysis(input);
      update({ progress: { done: 1, total: 1, unit: '文件' } }, true);
      await this.#publishWorkingIndex(file.nodeId);
      return result;
    }));
  }

  searchMedia(input) {
    const ids = this.#fileSourceIds();
    const excluded = this.#legacyExclusions(ids);
    const results = [];
    const tagOverrides = input.vector ? undefined : this.#mediaTagEdits().overrides;
    for (const id of ids) {
      if (input.nodeId && input.nodeId !== id) continue;
      results.push(...this.#indexRepository(id).searchMedia({
        ...input, nodeId: id, tagOverrides, excludedIds: excluded.get(id),
      }));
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

  async prepareMediaContent(fileId, { downloadPhotosOriginal = false, original = false, range, signal, head = false } = {}) {
    const file = this.#findFileRepository(fileId).getFile(fileId);
    if (!file || file.kind !== 'file' || !file.mediaType) {
      const error = new Error('媒体文件不存在');
      error.code = 'IO_NODE_NOT_FOUND';
      throw error;
    }
    const cacheKey = createHash('sha256')
      .update(`${file.id}\0${file.size}\0${file.modifiedAt || ''}\0${file.contentHash || file.md5 || ''}`)
      .digest('hex');
    const definition = this.getNode(file.nodeId);
    if (definition.type === 'photos') {
      if (!definition.enabled) throw Object.assign(new Error('系统图库节点已停用'), { code: 'PHOTOS_UNAUTHORIZED' });
      const node = this.createIoNode(file.nodeId);
      const status = await node.status();
      if (status.state !== 'ready') {
        throw Object.assign(new Error(status.error), { code: 'PHOTOS_UNAUTHORIZED' });
      }
      const folder = join(this.mediaCacheRoot, 'system-photos', cacheKey);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const originalImage = original && file.mediaType === 'image';
      const rendition = originalImage ? 'original' : 'preview';
      const key = join(folder, rendition);
      const cachedName = originalImage ? /^original\.[a-z0-9]{1,12}$/ : /^preview\.[a-z0-9]{1,12}$/;
      let pending = this.mediaExports.get(key);
      if (!pending) {
        pending = (async () => {
          const previous = (await readdir(folder)).find((name) => cachedName.test(name));
          if (previous) return join(folder, previous);
          const work = await mkdtemp(join(folder, 'prepare-'));
          try {
            const destination = join(work, rendition);
            const source = originalImage
              ? await node.prepareOriginal(file, destination, downloadPhotosOriginal)
              : await node.prepareAnalysis(file, destination, downloadPhotosOriginal);
            const result = join(folder, basename(source));
            await rename(source, result);
            return result;
          } finally {
            await rm(work, { force: true, recursive: true });
          }
        })().finally(() => this.mediaExports.delete(key));
        this.mediaExports.set(key, pending);
      }
      const path = await pending;
      return {
        path, name: file.name, type: file.mediaType, extension: extname(path), privatePreview: true,
        quality: file.mediaType === 'image' && !originalImage ? 'reduced' : 'original',
      };
    }
    if (downloadPhotosOriginal) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '仅系统图库支持此操作');
    const extension = extname(file.path).toLowerCase();
    if (definition.type === 'baidu') {
      if (!definition.enabled) throw Object.assign(new Error('百度网盘节点已停用'), { code: 'BAIDU_PREVIEW_UNAVAILABLE' });
      const node = this.createIoNode(file.nodeId);
      const media = { name: file.name, type: file.mediaType, extension, quality: 'original' };
      if (head && file.mediaType === 'video') return { ...media, remoteSize: file.size };
      const sizes = ['url3', 'url2', 'url1', 'icon'];
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), 40_000);
      timer.unref();
      const previewSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      try {
        if (file.mediaType === 'image' && !original) {
          const initialUrl = baiduThumbnail({ raw: file.metadata }, sizes);
          const initial = await this.#fetchThumbnail(initialUrl, previewSignal);
          if (initial) return { ...media, previewImage: initial, quality: 'reduced' };
          // A saved thumbnail URL can expire. Refresh only this image's metadata.
          const fresh = await node.stat(file.path, { signal: AbortSignal.any([previewSignal, AbortSignal.timeout(7000)]) }).catch(() => null);
          if (fresh?.kind === 'file' && (file.metadata.fs_id == null || fresh.id === String(file.metadata.fs_id))) {
            for (const size of sizes) {
              const url = baiduThumbnail(fresh, [size]);
              if (!url || url === initialUrl) continue;
              const preview = await this.#fetchThumbnail(url, previewSignal);
              if (preview) return { ...media, previewImage: preview, quality: 'reduced' };
            }
          }
        }
        const remote = await node.openMedia(file.path, file.metadata.fs_id, {
          range: file.mediaType === 'video' ? range : undefined,
          signal: previewSignal,
        });
        return { ...media, remote, remoteSize: remote.size ?? file.size };
      } catch (error) {
        const failure = cloudSyncFailure('预览', error);
        const message = timeout.signal.aborted ? '百度网盘响应超时'
          : failure.message === 'Cubby 未能完成此操作' ? '百度网盘暂时无法加载预览' : failure.message;
        throw Object.assign(new Error(message),
          { code: 'BAIDU_PREVIEW_UNAVAILABLE' });
      } finally {
        // Once the CDN responds, let playback continue until the browser closes the stream.
        clearTimeout(timer);
      }
    }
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
      quality: 'original',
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
    const { type } = this.getNode(nodeId);
    const queued = this.mediaAnalysisRuns.get(nodeId);
    if (queued?.mediaType === mediaType && queued.queuedStatus) return { ...queued.queuedStatus };
    const value = this.repository.getStateMeta(`media-analysis:${nodeId}:${mediaType}`);
    if (!value) return null;
    const state = JSON.parse(value);
    if (state.state === 'running' && this.mediaAnalysisRuns.get(nodeId)?.mediaType !== mediaType) {
      Object.assign(state, { state: 'interrupted', phase: null, current: null });
    }
    if (type === 'folder' && state.state !== 'running' && state.failures.length) {
      const index = this.#indexRepository(nodeId);
      const failures = state.failures.filter(({ id, path }) => (
        !isAppleDoublePath(path) || index.getFile(id)?.metadata.appleDouble !== true
      ));
      state.total -= state.failures.length - failures.length;
      state.failures = failures;
    }
    return state;
  }

  async startPendingMediaAnalysis(nodeId) {
    const { enabled, type } = this.getNode(nodeId);
    if (!enabled) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '该节点已停用');
    const existing = this.pendingMediaRuns.get(nodeId);
    if (existing) return existing.ready;
    this.#assertIndexIdle(nodeId);
    const batch = {};
    this.pendingMediaRuns.set(nodeId, batch);
    batch.ready = (async () => {
      const index = await this.#ensureNodeIndex(nodeId, true);
      if (!index?.getNodeDatabase(nodeId).exists) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '请先保存文件清单');
      }
      const queue = index.unanalyzedMediaTypes(nodeId, this.getNodeConfig(nodeId).rootPath, type === 'photos');
      if (!queue.length) return { started: [] };
      const [first, ...remaining] = queue;
      batch.keepWorker = remaining.length > 0;
      await this.startMediaAnalysis(nodeId, { mediaType: first }, batch);
      batch.done = (async () => {
        await this.waitForMediaAnalysis(nodeId, first);
        batch.keepWorker = false;
        for (const mediaType of remaining) {
          if (this.indexWriters.has(nodeId)) batch.session?.release();
          while (this.indexWriters.has(nodeId) && !this.directoryDiscoveriesStopped) await this.indexWriters.get(nodeId);
          if (this.directoryDiscoveriesStopped || !this.repository.db.isOpen || !this.getNode(nodeId).enabled) break;
          await this.startMediaAnalysis(nodeId, { mediaType }, batch);
          await this.waitForMediaAnalysis(nodeId, mediaType);
        }
      })().catch(() => { /* Each analysis records its own failure in the task history. */ });
      return { started: queue };
    })();
    void batch.ready.then(() => batch.done, () => {}).finally(() => {
      batch.session?.release();
      this.pendingMediaRuns.delete(nodeId);
      this.#scheduleAutomaticWork();
    });
    return batch.ready;
  }

  async startMediaAnalysis(nodeId, { mediaType, retry = false, downloadPhotosOriginal = false, automatic = false } = {},
    batch = null, workerRun = batch) {
    if (mediaType !== 'image' && mediaType !== 'video') {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '请选择分析图片或分析视频');
    }
    const running = this.mediaAnalysisRuns.get(nodeId);
    if (running?.mediaType === mediaType) return running.ready;
    if (this.pendingMediaRuns.has(nodeId) && this.pendingMediaRuns.get(nodeId) !== batch) {
      throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, '该节点已在启动待分析任务');
    }
    this.#assertIndexIdle(nodeId);
    const key = `media-analysis:${nodeId}:${mediaType}`;
    let ready;
    let reject;
    const started = new Promise((resolve, fail) => { ready = resolve; reject = fail; });
    const previous = this.getMediaAnalysisStatus(nodeId, mediaType);
    const phase = '准备媒体文件';
    const update = this.#beginBackgroundTask('media_analysis', nodeId, { mediaType, phase });
    const slot = this.#startInTaskSlot('media_analysis', update, phase);
    const queuedStatus = slot
      ? { state: 'running', phase: 'waiting', current: null, total: 0, succeeded: 0, failures: [], error: null }
      : null;
    if (queuedStatus) ready(queuedStatus);
    const run = { mediaType, ready: started, done: null, queuedStatus };
    this.mediaAnalysisRuns.set(nodeId, run);
    const analyze = () => this.#writeNodeIndex(nodeId, async () => {
      if (slot && !this.getNode(nodeId).enabled) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '该节点已停用');
      const index = await this.#ensureNodeIndex(nodeId);
      if (!index.getNodeDatabase(nodeId).exists) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, this.getNode(nodeId).type === 'photos'
          ? '请先扫描系统图库' : '请先扫描文件（清单与 MD5）');
      }
      const previousFailures = new Set(previous?.failures.map((file) => file.id));
      const isRootMedia = this.#rootMediaFilter(nodeId);
      const type = this.getNode(nodeId).type;
      let candidates = index.listFiles({ nodeId, kind: 'file', mediaType })
        .filter((file) => isRootMedia(file) && file.size <= MAX_MEDIA_ANALYSIS_BYTES);
      const unverified = new Set();
      if (type === 'folder') {
        const root = this.getNodeConfig(nodeId).root;
        const sidecars = candidates.filter(({ path, metadata }) => isAppleDoublePath(path) && metadata.appleDouble !== false);
        const checks = new Map();
        for (let offset = 0; offset < sidecars.length; offset += 32) {
          await Promise.all(sidecars.slice(offset, offset + 32).map(async (file) => {
            const status = file.metadata.appleDouble ?? await this.#classifyAppleDouble(root, file);
            if (status === null) unverified.add(file.id);
            else checks.set(file.id, status);
          }));
        }
        index.saveMediaSidecarChecks(nodeId, [...checks]);
        if ([...checks.values()].includes(true)) this.#markIndexPending(nodeId);
        candidates = candidates.filter(({ id }) => checks.get(id) !== true);
      }
      const compute = index.getNodeComputeIndex(nodeId);
      const files = candidates.filter(({ id }) => !compute.files[id]?.clipVectors && (!retry || previousFailures.has(id)));
      if (files.length && (type === 'baidu' || type === 'photos')) {
        const status = await this.#probeNodeStatus(nodeId);
        if (status.state !== 'ready') {
          throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, status.error || `节点尚未就绪：${status.state}`);
        }
      }
      if (files.length && !this.clipAnalyzer) throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '媒体分析未配置');
      const useWorker = this.clipAnalyzer === DEFAULT_CLIP_ANALYZER;
      if (files.length && useWorker && !existsSync(this.clipWorkers.command)) {
        throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '未安装本机 CLIP 分析环境');
      }
      const session = useWorker && files.length
        ? workerRun?.session || this.clipWorkers.createSession() : null;
      if (session && workerRun) workerRun.session = session;
      const state = {
        state: 'running', phase: null, current: null, total: files.length,
        succeeded: 0, failures: [], error: null,
      };
      const save = () => {
        this.repository.setStateMeta(key, JSON.stringify(state));
        const final = state.state !== 'running';
        const failed = state.failures.length;
        update({
          state: state.state === 'completed' && failed
            ? (state.succeeded ? 'partial' : 'failed') : state.state,
          phase: final ? null : ({
            downloading: type === 'photos' ? '读取系统图库媒体' : '获取网盘媒体',
            waiting: '等待可用的 CLIP 进程',
            analyzing: '计算 CLIP 向量与分类标签', publishing: '分析结果已保存，正在回传数据库',
          })[state.phase] || '准备媒体文件',
          current: state.current,
          progress: { done: state.succeeded + failed, total: state.total, unit: '文件' },
          error: state.error || (final && failed
            ? `${failed} 个文件分析失败：${state.failures[0].message}` : null),
        });
      };
      save();
      run.queuedStatus = null;
      ready(JSON.parse(JSON.stringify(state)));
      let lastClipExecution;
      const onExecution = (execution) => {
        if (lastClipExecution?.processId === execution.processId && lastClipExecution.threadId === execution.threadId) return;
        lastClipExecution = execution;
        update({ clipExecution: execution }, true);
      };
      try {
        await this.#processMediaFiles(nodeId, files, state, save, downloadPhotosOriginal === true, unverified, session, onExecution, index);
        if (!workerRun?.keepWorker || !session?.canHandoff()) session?.release();
        if (state.succeeded && (!automatic || !this.#indexPublishKeys(nodeId))) {
          await this.#publishWorkingIndex(nodeId, () => {
            if (state.phase === 'publishing') return;
            session?.release();
            state.phase = 'publishing';
            state.current = null;
            save();
          });
        }
        state.state = 'completed';
      } catch {
        session?.release();
        state.state = 'interrupted';
        state.error = '分析提前结束，已保存的结果会保留，可以继续分析';
      } finally {
        state.phase = null;
        state.current = null;
        save();
      }
    });
    run.done = (slot ? slot.then(analyze) : analyze()).catch((error) => {
      update({ state: 'failed', phase: null, error: error.message || '分析未完成' });
      reject(error);
    }).finally(() => this.mediaAnalysisRuns.delete(nodeId));
    return started;
  }

  async waitForMediaAnalysis(nodeId, mediaType) {
    await this.mediaAnalysisRuns.get(nodeId)?.done;
    return this.getMediaAnalysisStatus(nodeId, mediaType);
  }

  async #processMediaFiles(nodeId, files, state, save, downloadPhotosOriginal, unverified, session, onExecution, index) {
    if (!files.length) return;
    const node = this.createIoNode(nodeId);
    const remote = node.type === 'baidu';
    const photos = node.type === 'photos';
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
      state.current = photos ? file.name : file.path;
      save();
    };
    const fail = (file, message) => {
      state.failures.push({ id: file.id, path: photos ? file.name : file.path, message });
      save();
    };
    const analysisFailed = (file) => fail(file, 'CLIP 分析失败，请检查文件格式或本机模型');
    const analyze = async (sources) => {
      report('analyzing', sources[0].file);
      let results;
      try {
        const paths = sources.map((source) => source.localPath);
        results = await (session
          ? session.analyze(paths, (waiting) => report(waiting ? 'waiting' : 'analyzing', sources[0].file), onExecution)
          : this.clipAnalyzer(paths));
        if (results.length !== sources.length) throw invalidMediaAnalysis('分析结果数量不一致');
      } catch {
        if (!session && sources.length > 1) {
          for (const source of sources) await analyze([source]);
        } else {
          if (this.directoryDiscoveriesStopped) throw new Error('服务正在关闭');
          for (const { file } of sources) analysisFailed(file);
        }
        return;
      }
      for (const [position, { file }] of sources.entries()) {
        if (session && results[position] === null) {
          analysisFailed(file);
          continue;
        }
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
      if (this.directoryDiscoveriesStopped) throw new Error('服务正在关闭');
      const batch = [files[offset++]];
      while (batch[0].mediaType === 'image' && batch.length < 4 && files[offset]?.mediaType === 'image') {
        batch.push(files[offset++]);
      }
      const temporaryRoot = remote || photos ? await mkdtemp(join(tmpdir(), 'cubby-clip-')) : null;
      try {
        const sources = [];
        for (const file of batch) {
          if (unverified.has(file.id)) {
            fail(file, '无法确认文件类型，请刷新目录清单后重试');
            continue;
          }
          try {
            if (photos) {
              report('downloading', file);
              let localPath;
              if (file.metadata.sizeKnown !== true || file.mediaType === 'video') {
                localPath = await node.prepareOriginal(file, join(temporaryRoot, file.id), downloadPhotosOriginal);
                const { size } = await lstat(localPath);
                index.savePhotoOriginalSize(nodeId, file.id, size);
                if (size > MAX_MEDIA_ANALYSIS_BYTES) {
                  state.total--;
                  save();
                  continue;
                }
              }
              if (file.mediaType === 'image') {
                localPath = await node.prepareAnalysis(file, join(temporaryRoot, `${file.id}-preview`), downloadPhotosOriginal);
              }
              sources.push({ file, localPath });
              continue;
            }
            if (!remote) {
              const { absolute, size } = await node.resolveReadableFile(file.path);
              if (size > MAX_MEDIA_ANALYSIS_BYTES) {
                fail(file, '文件已超过 300 MB，请刷新文件清单');
                continue;
              }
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
            if (downloaded.size > MAX_MEDIA_ANALYSIS_BYTES || (file.size && downloaded.size !== file.size)) {
              fail(file, '下载文件大小与目录记录不一致');
              continue;
            }
            sources.push({ file, localPath });
          } catch (error) {
            fail(file, photos ? error.message : !remote ? '本地文件不可读' : file.mediaType === 'image' ? '百度网盘预览读取失败' : '百度网盘下载失败');
          }
        }
        if (sources.length) await analyze(sources);
      } finally {
        if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
      }
    }
  }
}
