import { posix } from 'node:path';
import { BaiduError, ERROR_CODES } from './errors.js';

export function normalizeAuthorizedPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw || !raw.startsWith('/') || raw.includes('\0') || raw.includes('\\')) {
    throw new BaiduError(ERROR_CODES.INVALID_PATH, '授权目录必须是绝对网盘路径', {
      details: { path: value },
    });
  }
  const normalized = posix.normalize(raw);
  if (!normalized.startsWith('/') || normalized === '.') {
    throw new BaiduError(ERROR_CODES.INVALID_PATH, '授权目录无效', {
      details: { path: value },
    });
  }
  return normalized;
}

/**
 * 只允许授权目录及其子路径。相对路径自动拼到授权目录。
 * 用 posix.normalize 消解 . / .. 后再做边界判断，避免 ../ 逃逸。
 */
export function normalizeRemotePath(input, root) {
  const authorizedRoot = normalizeAuthorizedPath(root);
  const raw = String(input ?? authorizedRoot).trim();
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw new BaiduError(ERROR_CODES.INVALID_PATH, '远端路径无效', { details: { path: input } });
  }
  const candidate = raw.startsWith('/') ? raw : `${authorizedRoot}/${raw}`;
  const normalized = posix.normalize(candidate);
  if (!normalized.startsWith('/') || normalized === '.') {
    throw new BaiduError(ERROR_CODES.INVALID_PATH, '远端路径无效', { details: { path: input } });
  }
  const insideRoot = authorizedRoot === '/'
    ? normalized.startsWith('/')
    : normalized === authorizedRoot || normalized.startsWith(`${authorizedRoot}/`);
  if (!insideRoot) {
    throw new BaiduError(ERROR_CODES.PATH_OUTSIDE_APP, `只能访问授权目录 ${authorizedRoot}`, {
      details: { path: input, root: authorizedRoot },
    });
  }
  return normalized;
}

export function validateName(value, label = '名称') {
  const name = String(value ?? '').trim();
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw new BaiduError(ERROR_CODES.INVALID_NAME, `${label}无效`, { details: { name } });
  }
  if (name.length > 255) {
    throw new BaiduError(ERROR_CODES.INVALID_NAME, `${label}过长`);
  }
  return name;
}

export function joinRemote(dir, name) {
  return posix.normalize(`${dir}/${name}`);
}

export function remoteBasename(remotePath) {
  return posix.basename(remotePath);
}

export function remoteDirname(remotePath) {
  return posix.dirname(remotePath);
}
