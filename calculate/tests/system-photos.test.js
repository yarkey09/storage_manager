import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { CalculateRepository, CalculateService } from '../index.js';

test('system photos saves a read-only inventory and gates network access per operation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cubby-photos-test-'));
  const repository = await CalculateRepository.open(join(root, 'state.sqlite'));
  let authorization = 'notDetermined';
  const calls = [];
  const photosBridge = {
    async request(operation, options = {}) {
      calls.push({ operation, ...options });
      if (operation === 'authorize') authorization = 'authorized';
      if (operation === 'status' || operation === 'authorize') return { authorization };
      if (operation === 'list') return { entries: [
        { assetId: 'image-1/L0/001', name: '相同名称', mediaType: 'image', modifiedAt: '2025-01-01T00:00:00Z' },
        { assetId: 'video-1/L0/001', name: '相同名称', mediaType: 'video', modifiedAt: '2025-01-01T00:00:00Z' },
      ] };
      if (operation === 'thumbnail') return Buffer.from('thumbnail');
      if (operation === 'export' && options.assetId.startsWith('video-') && !options.allowNetwork) throw Object.assign(new Error('原件位于 iCloud'), {
        code: 'PHOTOS_LOCAL_MEDIA_UNAVAILABLE',
      });
      const path = `${options.destination}${operation === 'export' ? '.mov' : '.jpg'}`;
      await writeFile(path, operation);
      return path;
    },
  };
  const service = new CalculateService(repository, {
    photosBridge, automaticInventory: true, mediaCacheRoot: join(root, 'media-cache'),
    clipAnalyzer: async (paths) => Promise.all(paths.map(async (path) => {
      const operation = await readFile(path, 'utf8');
      assert.equal(extname(path), operation === 'export' ? '.mov' : '.jpg');
      return operation === 'export'
        ? { type: 'video', embedding: { model: 'test-clip' }, keyframes: [{ embedding: { vector: [1, 0] } }] }
        : { type: 'image', embedding: { model: 'test-clip', vector: [0, 1] } };
    })),
  });
  try {
    await assert.rejects(service.createManagedNode({ type: 'photos' }), /请先授权/);
    assert.equal(calls.some(({ operation }) => operation === 'authorize'), false);
    assert.equal((await service.systemPhotosStatus(true)).state, 'ready');
    const { node } = await service.createManagedNode({ type: 'photos' });
    assert.equal(node.role, 'source');
    await service.waitForDirectoryDiscovery(node.id);
    assert.equal(repository.loadGraph().nodes[0].type, 'photos');
    assert.throws(() => service.updateNode(node.id, { role: 'both' }), /只读/);
    assert.equal((await service.createManagedNode({ type: 'photos' })).reused, true);
    await service.waitForDirectoryDiscovery(node.id);

    const content = await service.listNodeContent(node.id, null, { saveInventory: true });
    assert.deepEqual(content.entries.map(({ mediaType }) => mediaType), ['image', 'video']);
    assert.equal(content.inventory.summary.mediaFiles, 2);
    assert.equal(content.inventory.summary.fingerprintedFiles, 0);
    assert.equal(new Set(content.entries.map(({ path }) => path)).size, 2);
    assert.equal((await service.nodeStatus(node.id)).indexStats.videoFiles, 1);
    assert.equal(calls.some(({ operation }) => ['export', 'image'].includes(operation)), false);
    assert.equal((await service.prepareLocalThumbnail(node.id, content.entries[0].path)).toString(), 'thumbnail');

    await service.startMediaAnalysis(node.id, { mediaType: 'image' });
    assert.equal((await service.waitForMediaAnalysis(node.id, 'image')).succeeded, 1);
    await service.startMediaAnalysis(node.id, { mediaType: 'video' });
    assert.match((await service.waitForMediaAnalysis(node.id, 'video')).failures[0].message, /iCloud/);
    await service.startMediaAnalysis(node.id, { mediaType: 'video', retry: true, downloadPhotosOriginal: true });
    assert.equal((await service.waitForMediaAnalysis(node.id, 'video')).succeeded, 1);

    const catalog = await service.browseCatalog({ limit: 10, offset: 0 });
    const video = catalog.files.find(({ mediaType }) => mediaType === 'video');
    assert.equal(video.sourceType, 'photos');
    assert.equal(video.clipVectors, 1);
    await assert.rejects(service.prepareMediaContent(video.id), { code: 'PHOTOS_LOCAL_MEDIA_UNAVAILABLE' });
    await service.prepareMediaContent(video.id, { downloadPhotosOriginal: true });
    assert.equal(await readFile((await service.prepareMediaContent(video.id)).path, 'utf8'), 'export');
    authorization = 'denied';
    await assert.rejects(service.prepareMediaContent(video.id), { code: 'PHOTOS_UNAUTHORIZED' });
    assert.deepEqual(calls.filter(({ operation }) => operation === 'export').map(({ assetId, allowNetwork }) => [assetId, allowNetwork]),
      [['image-1/L0/001', false], ['video-1/L0/001', false], ['video-1/L0/001', true],
        ['video-1/L0/001', false], ['video-1/L0/001', true]]);

    service.closeNodeIndexes();
    const reopened = new CalculateService(repository, { photosBridge });
    try {
      assert.equal((await reopened.loadNodeDatabase(node.id)).summary.embeddedFiles, 2);
    } finally {
      reopened.closeNodeIndexes();
    }
  } finally {
    service.stopDirectoryDiscoveries();
    service.closeNodeIndexes();
    repository.close();
    await rm(root, { force: true, recursive: true });
  }
});
