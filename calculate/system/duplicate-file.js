import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

function changed() {
  return new Error('文件或目录已改变，请重新检查');
}

function sameVersion(left, right) {
  return right.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((key) => left[key] === right[key]);
}

export async function duplicateRootIdentity(root) {
  if (!isAbsolute(root)) throw changed();
  const canonicalRoot = await realpath(root);
  const info = await lstat(canonicalRoot, { bigint: true });
  if (!info.isDirectory()) throw changed();
  return { canonicalRoot, dev: info.dev, ino: info.ino };
}

async function assertRoot(root, expected) {
  const current = await duplicateRootIdentity(root);
  if (!expected || ['canonicalRoot', 'dev', 'ino'].some((key) => current[key] !== expected[key])) throw changed();
}

export async function verifyLocalFile(root, path, expectedSize, identity, { modifiedAt, algorithm } = {}) {
  if (!isAbsolute(root) || !path || isAbsolute(path)
    || path.split('/').some((part) => !part || ['.', '..', '.cubby'].includes(part.toLowerCase()))) throw changed();
  await assertRoot(root, identity);
  const absolute = join(identity.canonicalRoot, path);
  // Symlinks inside a node must never turn a listed path into a deletion of another file.
  if (await realpath(absolute) !== absolute) throw changed();
  const entry = await lstat(absolute, { bigint: true });
  if (!entry.isFile() || entry.size !== BigInt(expectedSize)) throw changed();
  if (modifiedAt !== undefined) {
    // The inventory uses regular Stats dates, which can round differently from BigIntStats.
    const inventoryTime = (await lstat(absolute)).mtime.toISOString();
    if (inventoryTime !== modifiedAt || !sameVersion(entry, await lstat(absolute, { bigint: true }))) throw changed();
  }
  if (!algorithm) return { root, identity, absolute, version: entry };
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!sameVersion(entry, before)) throw changed();
    const hashes = (algorithm === 'both' ? ['sha256', 'md5'] : [algorithm])
      .map((name) => [name, createHash(name)]);
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      for (const [, hash] of hashes) hash.update(chunk);
    }
    if (!sameVersion(before, await handle.stat({ bigint: true }))) throw changed();
    return { root, identity, absolute, version: before,
      ...Object.fromEntries(hashes.map(([name, hash]) => [name, hash.digest('hex')])) };
  } finally {
    await handle.close();
  }
}

export function verifyDuplicateFile(root, path, expectedSize, identity) {
  return verifyLocalFile(root, path, expectedSize, identity, { algorithm: 'both' });
}

export async function assertDuplicateFileCurrent(file) {
  await assertRoot(file.root, file.identity);
  if (await realpath(file.absolute) !== file.absolute
    || !sameVersion(file.version, await lstat(file.absolute, { bigint: true }))) throw changed();
}

async function unlinkVerifiedPath(file) {
  try {
    await unlink(file.absolute);
  } catch (error) {
    // Keep deletion errors distinct from the read-only checks immediately before unlink.
    throw Object.assign(new Error('删除文件失败', { cause: error }), {
      code: error.code, cleanupOperation: 'unlink',
    });
  }
}

export async function unlinkDuplicateCopy(base, copy) {
  if (base.version.dev === copy.version.dev && base.version.ino === copy.version.ino) {
    throw new Error('该副本与基准文件指向同一个文件，已停止清理');
  }
  await assertDuplicateFileCurrent(copy);
  await assertDuplicateFileCurrent(base);
  await unlinkVerifiedPath(copy);
}

export async function unlinkLocalFile(file) {
  await assertDuplicateFileCurrent(file);
  await unlinkVerifiedPath(file);
}
