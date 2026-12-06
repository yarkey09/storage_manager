import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export function isAppleDoublePath(path) {
  return /(?:^|\/)\._[^/]+$/.test(path);
}

// null means the indexed version could not be checked; do not infer the type from the name.
export async function readAppleDouble(root, file) {
  if (!isAppleDoublePath(file.path)) return false;
  if (file.size < 26) return false;
  if (!root || isAbsolute(file.path) || file.path.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  try {
    const path = join(await realpath(root), file.path);
    if (await realpath(path) !== path) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== file.size || info.mtime.toISOString() !== file.modifiedAt) return null;
      const header = Buffer.alloc(26);
      if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length) return null;
      if (header.readUInt32BE(0) !== 0x00051607 || ![0x00010000, 0x00020000].includes(header.readUInt32BE(4))) return false;
      const entries = header.readUInt16BE(24);
      return entries > 0 && 26 + entries * 12 <= info.size;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
