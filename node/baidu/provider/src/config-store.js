import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaiduError, ERROR_CODES } from './errors.js';
import { normalizeAuthorizedPath } from './paths.js';

export const DEFAULT_CONFIG_FILE = fileURLToPath(new URL('../.data/baidu.json', import.meta.url));

export function validateConfig(input) {
  const appKey = String(input?.appKey ?? '').trim();
  const secretKey = String(input?.secretKey ?? '').trim();
  const redirectUri = String(input?.redirectUri ?? '').trim();
  if (!appKey || !secretKey || !redirectUri) {
    throw new BaiduError(ERROR_CODES.INVALID_CONFIG, 'AppKey、SecretKey 和回调地址均不能为空');
  }
  if (appKey.length > 128 || secretKey.length > 256 || redirectUri.length > 2048) {
    throw new BaiduError(ERROR_CODES.INVALID_CONFIG, '应用配置字段过长');
  }
  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new BaiduError(ERROR_CODES.INVALID_CONFIG, '回调地址不是有效 URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new BaiduError(ERROR_CODES.INVALID_CONFIG, '回调地址必须使用 HTTP 或 HTTPS');
  }
  const rootPath = input?.rootPath ? normalizeAuthorizedPath(input.rootPath) : null;
  return { appKey, secretKey, redirectUri: parsed.toString(), rootPath };
}

export function configComplete(config) {
  return Boolean(config?.appKey && config?.secretKey && config?.redirectUri);
}

export class MemoryConfigStore {
  constructor(initial = null) {
    this.value = initial ? structuredClone(initial) : null;
    this.readOnly = false;
  }

  async load() {
    return this.value ? structuredClone(this.value) : null;
  }

  async save(config) {
    this.value = structuredClone(config);
    return structuredClone(this.value);
  }

  async clearToken() {
    if (!this.value) return null;
    return this.save({
      ...this.value,
      token: null,
      updatedAt: new Date().toISOString(),
    });
  }
}

/**
 * 供独立 CLI 和测试显式使用的文件存储。生产服务应注入 Calculate 持有的存储。
 * readOnly 用于只读联调，绝不回写来源文件。
 */
export class ConfigStore {
  constructor({ file = DEFAULT_CONFIG_FILE, readOnly = false } = {}) {
    this.file = file;
    this.readOnly = readOnly;
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') throw new Error('配置不是对象');
      return parsed;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof BaiduError) throw error;
      throw new BaiduError(ERROR_CODES.CONFIG_IO, `无法读取百度配置：${error.message}`, {
        cause: error,
      });
    }
  }

  async save(config) {
    if (this.readOnly) {
      throw new BaiduError(ERROR_CODES.CONFIG_READ_ONLY, '当前配置以只读方式打开，拒绝写入');
    }
    const directory = dirname(this.file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, this.file);
    await chmod(this.file, 0o600);
    return config;
  }

  async clearToken() {
    const current = await this.load();
    if (!current) return null;
    const next = { ...current, token: null, updatedAt: new Date().toISOString() };
    await this.save(next);
    return next;
  }
}
