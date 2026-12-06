import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { IoNode } from '../core/node.js';

const exec = promisify(execFile);
const source = fileURLToPath(new URL('./CubbyPhotos.swift', import.meta.url));
const plist = fileURLToPath(new URL('./Info.plist', import.meta.url));
export const SYSTEM_PHOTOS_ID = 'macos-system-photos';
export const SYSTEM_PHOTOS_NAME = '系统图库';

function failure(message, code = 'PHOTOS_UNAVAILABLE', cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

export class MacPhotosBridge {
  constructor({ cacheRoot = join(homedir(), 'Library', 'Caches', 'Cubby', 'PhotoKit') } = {}) {
    this.cacheRoot = cacheRoot;
  }

  async #build() {
    const stamp = createHash('sha256').update(await readFile(source)).update(await readFile(plist)).digest('hex');
    const bundle = join(this.cacheRoot, stamp, 'Cubby Photos.app');
    try {
      await readFile(join(bundle, 'Contents', 'Info.plist'));
      return bundle;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await mkdir(this.cacheRoot, { mode: 0o700, recursive: true });
    const stage = await mkdtemp(join(this.cacheRoot, 'build-'));
    try {
      const app = join(stage, 'Cubby Photos.app');
      const executable = join(app, 'Contents', 'MacOS', 'CubbyPhotos');
      await mkdir(dirname(executable), { recursive: true });
      await copyFile(plist, join(app, 'Contents', 'Info.plist'));
      await exec('/usr/bin/xcrun', ['swiftc', '-module-cache-path', join(stage, 'modules'), source, '-o', executable], { timeout: 100_000 });
      await exec('/usr/bin/codesign', ['--force', '--sign', '-', app], { timeout: 10_000 });
      await mkdir(dirname(bundle), { recursive: true });
      try {
        await rename(app, bundle);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
      return bundle;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async request(operation, { assetId, allowNetwork = false, destination, start, limit } = {}) {
    if (process.platform !== 'darwin') throw failure('系统图库仅在 macOS 上可用');
    this.build ??= this.#build().catch((cause) => {
      this.build = null;
      throw failure('无法准备系统图库组件，请确认已安装 Xcode 命令行工具', 'PHOTOS_BUILD_FAILED', cause);
    });
    const bundle = await this.build;
    const work = await mkdtemp(join(tmpdir(), 'cubby-photokit-'));
    try {
      const request = join(work, 'request.json');
      await writeFile(request, JSON.stringify({ operation, assetId, allowNetwork, start, limit }), { mode: 0o600 });
      let reply;
      try {
        await exec('/usr/bin/open', ['-n', ...(operation === 'authorize' ? [] : ['-g']), '-W', '-a', bundle, '--args', request],
          { timeout: allowNetwork ? 900_000 : 120_000 });
        reply = JSON.parse(await readFile(join(work, 'reply.json'), 'utf8'));
      } catch (cause) {
        throw failure('无法启动或读取系统图库组件，请确认服务在已登录的 Mac 桌面上运行', 'PHOTOS_HELPER_FAILED', cause);
      }
      if (reply.code) throw failure(reply.message, reply.code);
      if (!reply.media) return reply;
      if (!/^media\.[a-z0-9]{1,12}$/.test(reply.media)) throw failure('系统图库返回了无效的媒体文件');
      const media = join(work, reply.media);
      if (!destination) return await readFile(media);
      const target = `${destination}${reply.media.slice('media'.length)}`;
      await copyFile(media, target);
      return target;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}

function assetIdFor(path) {
  if (typeof path !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(path)) {
    throw failure('图库项目标识无效', 'PHOTOS_INVALID_ASSET');
  }
  const id = Buffer.from(path, 'base64url').toString('utf8');
  if (Buffer.from(id).toString('base64url') !== path) throw failure('图库项目标识无效', 'PHOTOS_INVALID_ASSET');
  return id;
}

export class SystemPhotosNode extends IoNode {
  constructor(definition, { photosBridge } = {}) {
    super({ ...definition, role: 'source', capabilities: { list: true, auth: true } });
    this.bridge = photosBridge || new MacPhotosBridge();
  }

  async status(authorize = false) {
    const descriptor = this.descriptor();
    try {
      const { authorization } = await this.bridge.request(authorize ? 'authorize' : 'status');
      if (authorization === 'authorized') return { ...descriptor, state: 'ready' };
      return {
        ...descriptor, state: 'unauthorized', authorization,
        error: authorization === 'notDetermined' ? '请先授权访问系统图库'
          : authorization === 'restricted' ? '这台 Mac 限制了图库访问'
            : '请在系统设置 → 隐私与安全性 → 照片中允许影格系统图库访问',
      };
    } catch (error) {
      return { ...descriptor, state: 'error', error: error.message };
    }
  }

  async list(path = '', page) {
    if (path) throw failure('系统图库没有子目录', 'PHOTOS_INVALID_PATH');
    const { entries, total } = await this.bridge.request('list', page);
    const selected = page && total == null ? entries.slice(page.start, page.start + page.limit) : entries;
    const mapped = selected.map(({ assetId, name, mediaType, modifiedAt }) => ({
      path: Buffer.from(assetId).toString('base64url'), name, kind: 'file', mediaType,
      size: 0, modifiedAt, raw: { sizeKnown: false },
    }));
    return page ? { entries: mapped, hasMore: page.start + mapped.length < (total ?? entries.length) } : mapped;
  }

  thumbnail(path) {
    return this.bridge.request('thumbnail', { assetId: assetIdFor(path) });
  }

  prepareOriginal(file, destination, allowNetwork) {
    return this.bridge.request('export', { assetId: assetIdFor(file.path), allowNetwork, destination });
  }

  prepareAnalysis(file, destination, allowNetwork) {
    if (file.mediaType !== 'image') return this.prepareOriginal(file, destination, allowNetwork);
    return this.bridge.request('image', {
      assetId: assetIdFor(file.path), allowNetwork, destination,
    });
  }
}

export const createSystemPhotosNode = (definition, dependencies) => new SystemPhotosNode(definition, dependencies);
