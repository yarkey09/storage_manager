import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { folderIdentity, selectFolder } from '../system/folder-picker.js';

test('folder identity uses canonical absolute path hash and folder name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cubby-picker-'));
  try {
    const identity = await folderIdentity(root);
    const canonicalRoot = await realpath(root);
    assert.equal(identity.path, canonicalRoot);
    assert.equal(identity.name, basename(canonicalRoot));
    assert.equal(identity.id, createHash('sha256').update(canonicalRoot).digest('hex'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('folder picker reports user cancellation without a path', async () => {
  const execFileImpl = (_file, _args, _options, callback) => {
    const error = new Error('User canceled.');
    error.code = 1;
    callback(error, '', 'execution error: User canceled. (-128)');
  };
  await assert.rejects(
    selectFolder({ execFileImpl }),
    (error) => error.code === 'FOLDER_SELECTION_CANCELLED',
  );
});
