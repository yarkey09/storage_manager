import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';

export async function folderIdentity(inputPath) {
  const root = await realpath(String(inputPath || '').trim());
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error('选择的路径不是文件夹');
  return {
    id: createHash('sha256').update(root).digest('hex'),
    name: basename(root) || parse(root).root,
    path: root,
  };
}

export async function listMountedVolumes() {
  if (process.platform !== 'darwin') return { supported: false, volumes: [] };
  const root = '/Volumes';
  const [entries, parent] = await Promise.all([readdir(root, { withFileTypes: true }), stat(root)]);
  const candidates = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
    const path = join(root, name);
    try {
      const info = await stat(path);
      return info.isDirectory() && info.dev !== parent.dev ? { name, path } : null;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
  }));
  return { supported: true, volumes: candidates.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)) };
}

export function selectFolder({ execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      '/usr/bin/osascript',
      [
        '-e',
        'set selectedFolder to choose folder with prompt "选择要添加到 Cubby 的文件夹"',
        '-e',
        'POSIX path of selectedFolder',
      ],
      { encoding: 'utf8' },
      async (error, stdout, stderr) => {
        if (error) {
          const cancelled = error.code === 1
            && /cancel|canceled|-128/i.test(`${stderr || ''} ${error.message || ''}`);
          const result = new Error(cancelled ? '已取消选择文件夹' : '无法打开访达文件夹选择器');
          result.code = cancelled ? 'FOLDER_SELECTION_CANCELLED' : 'FOLDER_SELECTION_FAILED';
          reject(result);
          return;
        }
        try {
          resolve(await folderIdentity(stdout.trim()));
        } catch (identityError) {
          identityError.code = 'FOLDER_SELECTION_INVALID';
          reject(identityError);
        }
      },
    );
  });
}
