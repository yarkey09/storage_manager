import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  stat,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { IoNode } from '../core/node.js';
import { IO_NODE_ERROR_CODES, IoNodeError, nodeError } from '../core/errors.js';

const LOCAL_CAPABILITIES = Object.freeze({
  list: true,
  stat: true,
  mkdir: true,
  importFile: true,
  exportFile: true,
  watch: true,
  fingerprint: true,
});

export const MACOS_VOLUME_METADATA_NAMES = Object.freeze(['.spotlight-v100', '.fseventsd', '.trashes', '.temporaryitems']);
const MACOS_VOLUME_METADATA = new Set(MACOS_VOLUME_METADATA_NAMES);

export function isMacVolumeMetadataPath(path) {
  return path.split('/').some((name) => MACOS_VOLUME_METADATA.has(name.toLowerCase()));
}

function validateRelativePath(value = '') {
  const path = String(value ?? '').trim();
  if (path.includes('\0')) {
    throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '路径包含空字符');
  }
  return path;
}

function mapEntry(entry, info) {
  return {
    name: entry.name,
    path: entry.path,
    kind: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
    size: info.isFile() ? info.size : 0,
    modifiedAt: info.mtime.toISOString(),
  };
}

export class FolderNode extends IoNode {
  constructor({ id, name, role = 'both', config = {}, type = 'folder' }) {
    const configuredRoot = String(config.root ?? '');
    if (!configuredRoot || !isAbsolute(configuredRoot)) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_CONFIG, '文件夹节点必须配置绝对 root 路径', {
        nodeId: id,
      });
    }
    const root = resolve(configuredRoot);
    super({
      id,
      type,
      name,
      role,
      config: { ...config, root },
      capabilities: { ...LOCAL_CAPABILITIES, ...(config.capabilities || {}) },
    });
    this.root = root;
  }

  async status() {
    try {
      const info = await stat(this.root);
      if (!info.isDirectory()) throw new Error('root is not a directory');
      return { ...this.descriptor(), state: 'ready', root: this.root };
    } catch (error) {
      return {
        ...this.descriptor(),
        state: error.code === 'ENOENT' ? 'offline' : 'error',
        root: this.root,
        error: error.message,
      };
    }
  }

  async list(path = '', options) {
    this.assertCapability('list');
    if (isMacVolumeMetadataPath(this.root) || isMacVolumeMetadataPath(String(path))) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, 'macOS 系统目录不纳入节点文件清单', {
        nodeId: this.id, operation: 'list',
      });
    }
    const absolute = await this.#resolveExisting(path);
    const entries = await readdir(absolute, { withFileTypes: true });
    const ordered = entries.filter(({ name }) => name !== options?.exclude && !isMacVolumeMetadataPath(name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
        || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const readPage = async (start, limit) => {
      const selected = ordered.slice(start, start + limit);
      const result = [];
      for (let offset = 0; offset < selected.length; offset += 80) {
        result.push(...await Promise.all(selected.slice(offset, offset + 80).map(async (entry) => {
          const child = join(absolute, entry.name);
          return mapEntry({ name: entry.name, path: this.#toNodePath(child) }, await lstat(child));
        })));
      }
      return { entries: result, hasMore: start + result.length < ordered.length };
    };
    if (!options) return (await readPage(0, ordered.length)).entries;
    return { ...await readPage(options.start, options.limit), readPage };
  }

  async stat(path = '') {
    this.assertCapability('stat');
    const absolute = await this.#resolveExisting(path);
    return mapEntry({
      name: basename(absolute) || basename(this.root),
      path: this.#toNodePath(absolute),
    }, await stat(absolute));
  }

  async resolveReadableFile(path) {
    const absolute = await this.#resolveExisting(path);
    const info = await stat(absolute);
    if (!info.isFile()) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '需要普通文件', { nodeId: this.id });
    }
    return { absolute, size: info.size, modifiedAt: info.mtimeMs };
  }

  async mkdir(parent = '', name) {
    this.assertCapability('mkdir');
    const safeName = String(name ?? '').trim();
    if (
      !safeName
      || safeName === '.'
      || safeName === '..'
      || safeName.includes('/')
      || safeName.includes('\\')
      || safeName.includes('\0')
    ) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '文件夹名称无效', {
        nodeId: this.id,
        operation: 'mkdir',
      });
    }
    const parentPath = await this.#resolveExisting(parent);
    const target = await this.#resolveTarget(join(this.#toNodePath(parentPath), safeName));
    await mkdir(target, { recursive: false });
    return this.stat(this.#toNodePath(target));
  }

  async importFile(sourceLocalPath, destinationPath, { overwrite = false, onProgress } = {}) {
    this.assertCapability('importFile');
    const source = resolve(String(sourceLocalPath ?? ''));
    const sourceInfo = await stat(source);
    if (!sourceInfo.isFile()) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '导入源必须是普通文件', {
        nodeId: this.id,
        operation: 'importFile',
      });
    }
    const target = await this.#resolveTarget(destinationPath);
    await mkdir(dirname(target), { recursive: true });
    if (!overwrite) {
      try {
        await access(target);
        throw nodeError(IO_NODE_ERROR_CODES.IO_FAILED, `目标文件已存在：${destinationPath}`, {
          nodeId: this.id,
          operation: 'importFile',
          details: { reason: 'ALREADY_EXISTS' },
        });
      } catch (error) {
        if (error instanceof IoNodeError) throw error;
        if (error.code !== 'ENOENT') throw error;
      }
    }
    onProgress?.({ phase: 'copying', completed: 0, total: sourceInfo.size });
    if (overwrite) {
      await copyFile(source, target);
    } else {
      await pipeline(createReadStream(source), createWriteStream(target, { flags: 'wx' }));
    }
    onProgress?.({ phase: 'completed', completed: sourceInfo.size, total: sourceInfo.size });
    return this.stat(this.#toNodePath(target));
  }

  async exportFile(sourcePath, destinationLocalPath, options = {}) {
    this.assertCapability('exportFile');
    const source = await this.#resolveExisting(sourcePath);
    const sourceInfo = await stat(source);
    if (!sourceInfo.isFile()) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '导出源必须是普通文件', {
        nodeId: this.id,
        operation: 'exportFile',
      });
    }
    const destination = resolve(String(destinationLocalPath ?? ''));
    await mkdir(dirname(destination), { recursive: true });
    if (!options.overwrite) {
      try {
        await access(destination);
        throw nodeError(IO_NODE_ERROR_CODES.IO_FAILED, `目标文件已存在：${destination}`, {
          nodeId: this.id,
          operation: 'exportFile',
          details: { reason: 'ALREADY_EXISTS' },
        });
      } catch (error) {
        if (error instanceof IoNodeError) throw error;
        if (error.code !== 'ENOENT') throw error;
      }
    }
    await copyFile(source, destination);
    return { path: destination, size: sourceInfo.size };
  }

  async fingerprint(path) {
    this.assertCapability('fingerprint');
    const absolute = await this.#resolveExisting(path);
    const info = await stat(absolute);
    if (!info.isFile()) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_PATH, '只能计算普通文件的指纹', {
        nodeId: this.id,
        operation: 'fingerprint',
      });
    }
    const md5 = createHash('md5');
    const sha256 = createHash('sha256');
    for await (const chunk of createReadStream(absolute)) {
      md5.update(chunk);
      sha256.update(chunk);
    }
    return {
      size: info.size,
      md5: md5.digest('hex'),
      contentHash: sha256.digest('hex'),
      algorithm: 'sha256',
    };
  }

  async #resolveExisting(path) {
    const target = await this.#resolveTarget(path);
    let canonicalRoot;
    let canonicalTarget;
    try {
      [canonicalRoot, canonicalTarget] = await Promise.all([realpath(this.root), realpath(target)]);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw nodeError(IO_NODE_ERROR_CODES.NOT_FOUND, `路径不存在：${path}`, {
          nodeId: this.id,
          details: { path },
          cause: error,
        });
      }
      throw error;
    }
    this.#assertInside(canonicalTarget, canonicalRoot);
    // Keep the lexical path rooted at this.root. On macOS /var resolves to
    // /private/var; returning the canonical form would corrupt later relative paths.
    return target;
  }

  async #resolveTarget(path) {
    const value = validateRelativePath(path);
    const target = resolve(this.root, value || '.');
    this.#assertInside(target, this.root);
    let cursor = target;
    while (cursor !== dirname(cursor)) {
      try {
        await lstat(cursor);
        const [canonicalRoot, canonicalCursor] = await Promise.all([
          realpath(this.root),
          realpath(cursor),
        ]);
        this.#assertInside(canonicalCursor, canonicalRoot);
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        cursor = dirname(cursor);
      }
    }
    return target;
  }

  #assertInside(target, root) {
    const rel = relative(root, target);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw nodeError(IO_NODE_ERROR_CODES.PATH_OUTSIDE_ROOT, `路径越出节点根目录：${target}`, {
        nodeId: this.id,
        details: { root, target },
      });
    }
  }

  #toNodePath(absolute) {
    return relative(this.root, absolute).split(sep).join('/');
  }
}

export function createFolderNode(definition) {
  return new FolderNode(definition);
}
