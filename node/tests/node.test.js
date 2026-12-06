import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BaiduNode,
  IO_NODE_ERROR_CODES,
  FolderNode,
  createDefaultRegistry,
} from '../index.js';

async function withTemp(run) {
  const root = await mkdtemp(join(tmpdir(), 'cubby-node-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('default registry creates known node types and rejects unknown types', () => {
  const registry = createDefaultRegistry();
  assert.deepEqual(registry.types(), ['baidu', 'folder', 'photos']);
  const node = registry.create({
    id: 'inbox-1',
    type: 'folder',
    name: 'Inbox',
    role: 'source',
    config: { root: '/tmp' },
  });
  assert.ok(node instanceof FolderNode);
  assert.equal(node.type, 'folder');
  assert.throws(
    () => registry.create({ id: 'x', type: 'missing', name: 'Missing' }),
    (error) => error.code === IO_NODE_ERROR_CODES.TYPE_NOT_FOUND,
  );
  assert.throws(
    () => registry.create({
      id: 'relative',
      type: 'folder',
      name: 'Relative',
      config: { root: 'relative/path' },
    }),
    (error) => error.code === IO_NODE_ERROR_CODES.INVALID_CONFIG,
  );
});

test('folder node lists, creates, imports and exports files without overwrite', async () => {
  await withTemp(async (workspace) => {
    const root = join(workspace, 'root');
    const source = join(workspace, 'source.txt');
    const exported = join(workspace, 'out', 'copy.txt');
    await mkdir(root);
    await writeFile(source, 'hello cubby');
    const node = new FolderNode({ id: 'folder-1', name: 'Folder', config: { root } });
    assert.equal((await node.status()).state, 'ready');
    await node.mkdir('', 'photos');
    const imported = await node.importFile(source, 'photos/source.txt');
    assert.deepEqual([imported.path, imported.size], ['photos/source.txt', 11]);
    assert.deepEqual((await node.list('photos')).map((entry) => entry.name), ['source.txt']);
    await assert.rejects(
      node.importFile(source, 'photos/source.txt'),
      (error) => error.details?.reason === 'ALREADY_EXISTS',
    );
    await node.exportFile('photos/source.txt', exported);
    assert.equal(await readFile(exported, 'utf8'), 'hello cubby');
    const fingerprint = await node.fingerprint('photos/source.txt');
    assert.equal(fingerprint.size, 11);
    assert.equal(fingerprint.md5, 'af681b87c8b5a300fb2a3eb4df81a60d');
    assert.equal(fingerprint.contentHash.length, 64);
  });
});

test('folder node rejects parent traversal and symlink escape', async (t) => {
  await withTemp(async (workspace) => {
    const root = join(workspace, 'root');
    const outside = join(workspace, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret');
    try {
      await symlink(outside, join(root, 'escape'));
    } catch (error) {
      if (error.code === 'EPERM') {
        t.skip('symlink creation is not permitted');
        return;
      }
      throw error;
    }
    const node = new FolderNode({ id: 'folder-1', name: 'Folder', config: { root } });
    await assert.rejects(
      node.stat('../outside/secret.txt'),
      (error) => error.code === IO_NODE_ERROR_CODES.PATH_OUTSIDE_ROOT,
    );
    await assert.rejects(
      node.stat('escape/secret.txt'),
      (error) => error.code === IO_NODE_ERROR_CODES.PATH_OUTSIDE_ROOT,
    );
  });
});

test('baidu node adapts provider methods to the common contract', async () => {
  const calls = [];
  const provider = {
    status: async () => ({ state: 'authorized', root: '/apps/cubby' }),
    list: async (path) => ({
      dir: path,
      root: '/apps/cubby',
      hasMore: false,
      list: [{ fs_id: 7, server_filename: 'a.jpg', path: `${path}/a.jpg`, isdir: 0, size: 42 }],
    }),
    stat: async (path) => ({ fs_id: 7, server_filename: 'a.jpg', path, isdir: 0, size: 42 }),
    mkdir: async (parent, name) => ({ path: `${parent}/${name}` }),
    upload: async (source, options) => {
      calls.push(['upload', source, options.remoteDir, options.remoteName]);
      return { remotePath: `${options.remoteDir}/${options.remoteName}`, verified: true };
    },
    download: async (fsId, destination) => {
      calls.push(['download', fsId, destination]);
      return { path: destination, verified: true };
    },
    quota: async () => ({ quota: { used: 1, total: 2 } }),
    configure: async (credentials) => {
      calls.push(['configure', credentials.appKey, credentials.redirectUri]);
      return { state: 'configured', appKeyHint: '••••-key' };
    },
    beginAuth: async () => ({ url: 'https://example.test/oauth', mode: 'callback' }),
    completeAuth: async (code, state) => {
      calls.push(['completeAuth', code, state]);
      return { state: 'authorized', authorized: true };
    },
    disconnect: async () => ({ state: 'configured', authorized: false }),
  };
  const node = new BaiduNode(
    { id: 'baidu-1', name: 'Baidu', config: {} },
    { provider },
  );
  assert.equal((await node.status()).state, 'ready');
  const listing = await node.list('/apps/cubby');
  assert.deepEqual([listing.entries[0].id, listing.entries[0].kind], ['7', 'file']);
  await node.importFile('/tmp/local.jpg', '/apps/cubby/2026/local.jpg');
  await node.exportFile('/apps/cubby/a.jpg', '/tmp/a.jpg');
  assert.deepEqual(calls, [
    ['upload', '/tmp/local.jpg', '/apps/cubby/2026', 'local.jpg'],
    ['download', 7, '/tmp/a.jpg'],
  ]);
  assert.equal((await node.configure({
    appKey: 'app-key',
    secretKey: 'secret',
    redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
  })).appKeyHint, '••••-key');
  assert.equal((await node.beginAuth()).mode, 'callback');
  assert.equal((await node.completeAuth('oauth-code', 'oauth-state')).authorized, true);
  assert.equal((await node.disconnect()).authorized, false);
  assert.deepEqual(calls.slice(2), [
    ['configure', 'app-key', 'http://127.0.0.1:4190/api/baidu/oauth/callback'],
    ['completeAuth', 'oauth-code', 'oauth-state'],
  ]);
  assert.equal(node.capabilities.delete, false);
  assert.equal((await node.fingerprint('/apps/cubby/a.jpg')).size, 42);
});
