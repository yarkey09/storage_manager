import { posix } from 'node:path';
import { BaiduProvider } from './provider/index.js';
import { IoNode } from '../core/node.js';
import { IO_NODE_ERROR_CODES, IoNodeError, nodeError } from '../core/errors.js';

const BAIDU_CAPABILITIES = Object.freeze({
  list: true,
  stat: true,
  mkdir: true,
  importFile: true,
  exportFile: true,
  quota: true,
  fingerprint: true,
  auth: true,
  delete: false,
});

function normalizeEntry(entry) {
  return {
    id: entry.fs_id == null ? null : String(entry.fs_id),
    name: entry.server_filename,
    path: entry.path,
    kind: Number(entry.isdir) === 1 ? 'directory' : 'file',
    size: Number(entry.size || 0),
    md5: entry.md5 || null,
    modifiedAt: entry.server_mtime
      ? new Date(Number(entry.server_mtime) * 1000).toISOString()
      : null,
    raw: entry,
  };
}

export class BaiduNode extends IoNode {
  constructor({ id, name, role = 'sink', config = {} }, { provider } = {}) {
    super({
      id,
      type: 'baidu',
      name,
      role,
      config,
      capabilities: BAIDU_CAPABILITIES,
    });
    this.provider = provider || new BaiduProvider();
  }

  async configure(credentials) { return this.provider.configure(credentials); }
  async beginAuth() { return this.provider.beginAuth(); }
  async completeAuth(code, state) { return this.provider.completeAuth(code, state); }
  async disconnect() { return this.provider.disconnect(); }

  async status() {
    try {
      const status = await this.provider.status();
      const stateMap = {
        configured: 'unauthorized',
        authorized: 'ready',
        expired: 'expired',
        unconfigured: 'unconfigured',
      };
      return {
        ...this.descriptor(),
        ...status,
        state: stateMap[status.state] || status.state || 'error',
        providerState: status.state,
      };
    } catch (error) {
      throw this.#mapError(error, 'status');
    }
  }

  async list(path, options) {
    this.assertCapability('list');
    try {
      const result = await this.provider.list(path, options);
      return {
        path: result.dir,
        root: result.root,
        hasMore: result.hasMore,
        entries: result.list.map(normalizeEntry),
      };
    } catch (error) {
      throw this.#mapError(error, 'list');
    }
  }

  async stat(path, options) {
    this.assertCapability('stat');
    try {
      return normalizeEntry(await this.provider.stat(path, options));
    } catch (error) {
      throw this.#mapError(error, 'stat');
    }
  }

  async mkdir(parent, name) {
    this.assertCapability('mkdir');
    try {
      const result = await this.provider.mkdir(parent, name);
      return { ...result, kind: 'directory', name };
    } catch (error) {
      throw this.#mapError(error, 'mkdir');
    }
  }

  async importFile(sourceLocalPath, destinationPath, options = {}) {
    this.assertCapability('importFile');
    const normalizedDestination = String(destinationPath || sourceLocalPath).replaceAll('\\', '/');
    const remoteName = posix.basename(normalizedDestination);
    const remoteDir = posix.dirname(normalizedDestination);
    try {
      return await this.provider.upload(sourceLocalPath, {
        remoteDir: remoteDir === '.' ? null : remoteDir,
        fileName: remoteName,
        remoteName,
        onProgress: options.onProgress,
      });
    } catch (error) {
      throw this.#mapError(error, 'importFile');
    }
  }

  async exportFile(sourcePath, destinationLocalPath, options = {}) {
    this.assertCapability('exportFile');
    try {
      const entry = typeof sourcePath === 'object'
        ? sourcePath
        : await this.provider.stat(sourcePath);
      if (entry.fs_id == null) {
        throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '百度文件缺少 fs_id，无法下载', {
          nodeId: this.id,
          operation: 'exportFile',
        });
      }
      return await this.provider.download(entry.fs_id, destinationLocalPath, options);
    } catch (error) {
      if (error instanceof IoNodeError) throw error;
      throw this.#mapError(error, 'exportFile');
    }
  }

  async openMedia(path, fsId, options = {}) {
    try {
      const id = fsId ?? (await this.provider.stat(path, { signal: options.signal })).fs_id;
      return await this.provider.openMedia(id, { ...options, expectedPath: path });
    } catch (error) {
      throw this.#mapError(error, 'preview');
    }
  }

  async quota() {
    this.assertCapability('quota');
    try {
      return await this.provider.quota();
    } catch (error) {
      throw this.#mapError(error, 'quota');
    }
  }

  async fingerprint(path, { entry } = {}) {
    this.assertCapability('fingerprint');
    if (entry?.raw?.fs_id) {
      try {
        const meta = await this.provider.verify({ fsId: entry.raw.fs_id, path, size: entry.size });
        if (meta.path !== path) {
          throw nodeError(IO_NODE_ERROR_CODES.NOT_FOUND, '网盘文件位置已改变', { nodeId: this.id, operation: 'fingerprint' });
        }
        return { size: meta.size, md5: meta.md5, contentHash: null, algorithm: meta.md5 ? 'md5' : null };
      } catch (error) {
        throw this.#mapError(error, 'fingerprint');
      }
    }
    entry ??= await this.stat(path);
    return {
      size: entry.size,
      md5: entry.md5,
      contentHash: null,
      algorithm: entry.md5 ? 'md5' : null,
    };
  }

  #mapError(error, operation) {
    if (error instanceof IoNodeError) return error;
    return nodeError(IO_NODE_ERROR_CODES.IO_FAILED, error.message || `百度节点 ${operation} 失败`, {
      nodeId: this.id,
      operation,
      details: {
        provider: 'baidu',
        providerCode: error.code || null,
        providerDetails: error.details || null,
      },
      cause: error,
    });
  }
}

export function createBaiduNode(definition, dependencies) {
  return new BaiduNode(definition, dependencies);
}
