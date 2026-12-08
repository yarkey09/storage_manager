import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { CalculateRepository, CalculateService } from '../index.js';

async function withService(run) {
  const root = await mkdtemp(join(tmpdir(), 'cubby-calculate-'));
  const database = join(root, 'state', 'calculate.sqlite');
  const repository = await CalculateRepository.open(database);
  try {
    await run({
      root,
      database,
      repository,
      service: new CalculateService(repository, {
        clipAnalyzer: null,
        mediaCacheRoot: join(root, 'media-cache'),
      }),
    });
  } finally {
    repository.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('graph and private node configuration survive repository reopen', async () => {
  await withService(async ({ database, repository, service }) => {
    service.mutateGraph((graph) => graph.addNode({
      id: 'archive',
      type: 'folder',
      name: 'Archive',
      role: 'both',
    }));
    service.setNodeConfig('archive', { root: '/tmp/archive', secret: 'private' });
    service.mutateGraph((graph) => graph.updateNode('archive', {
      metadata: { layout: { position: { x: 180, y: 96 } } },
    }));
    repository.close();

    const reopened = await CalculateRepository.open(database);
    try {
      const restored = new CalculateService(reopened);
      assert.equal(restored.graph.getNode('archive').name, 'Archive');
      assert.deepEqual(restored.getNodeConfig('archive'), {
        root: '/tmp/archive',
        secret: 'private',
      });
      assert.deepEqual(restored.graph.getNode('archive').metadata, {
        layout: { position: { x: 180, y: 96 } },
      });
    } finally {
      reopened.close();
    }
    repository.close = () => {};
  });
});

test('Photos previews keep the reduced image while the original is requested separately', async () => {
  await withService(async ({ root, service }) => {
    service.nodeIndexCacheRoot = join(root, 'index-cache');
    const exports = [];
    service.photosBridge = {
      async request(operation, options) {
        if (operation === 'status') return { authorization: 'authorized' };
        if (operation === 'list') {
          return { entries: [{ assetId: 'test/photo', name: 'photo.jpg', mediaType: 'image' }] };
        }
        exports.push([operation, options.allowNetwork]);
        if (operation === 'export' && !options.allowNetwork) {
          throw Object.assign(new Error('原图位于 iCloud'), { code: 'PHOTOS_LOCAL_MEDIA_UNAVAILABLE' });
        }
        const path = `${options.destination}.jpg`;
        await writeFile(path, operation === 'image' ? 'reduced image' : 'original bytes');
        return path;
      },
    };
    try {
      const { node } = await service.createManagedNode({ type: 'photos' }, {});
      const [file] = await service.scanNode(node.id);
      const preview = await service.prepareMediaContent(file.id);
      assert.equal(preview.quality, 'reduced');
      await assert.rejects(service.prepareMediaContent(file.id, { original: true }), { code: 'PHOTOS_LOCAL_MEDIA_UNAVAILABLE' });
      await service.prepareMediaContent(file.id, { original: true, downloadPhotosOriginal: true });
      const original = await service.prepareMediaContent(file.id, { original: true });
      assert.equal(original.quality, 'original');
      assert.equal(await readFile(original.path, 'utf8'), 'original bytes');
      assert.equal(await readFile(preview.path, 'utf8'), 'reduced image');
      assert.equal((await service.prepareMediaContent(file.id)).path, preview.path);
      assert.deepEqual(exports, [['image', false], ['export', false], ['export', true]]);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('node scan inventories files and builds cross-node duplicate groups', async () => {
  await withService(async ({ root, service }) => {
    const firstRoot = join(root, 'first');
    const secondRoot = join(root, 'second');
    await Promise.all([mkdir(firstRoot), mkdir(secondRoot)]);
    await Promise.all([
      writeFile(join(firstRoot, 'same.jpg'), 'identical'),
      writeFile(join(secondRoot, 'copy.jpg'), 'identical'),
      writeFile(join(secondRoot, 'different.txt'), 'different'),
    ]);
    for (const [id, nodeRoot] of [['first', firstRoot], ['second', secondRoot]]) {
      service.mutateGraph((graph) => graph.addNode({
        id,
        type: 'folder',
        name: id,
      }));
      service.setNodeConfig(id, { root: nodeRoot });
      await service.scanNode(id);
    }

    const files = service.listFiles({ kind: 'file' });
    assert.equal(files.length, 3);
    assert.equal(files.find((file) => file.name === 'same.jpg').mediaType, 'image');
    const { groups, checkedCount } = service.listDuplicates();
    assert.equal(checkedCount, 3);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].files.map((file) => file.nodeId), ['first', 'second']);
    assert.equal(groups[0].algorithm, 'sha256');
    const refreshed = service.refreshDuplicates();
    assert.equal(service.refreshDuplicates(), refreshed);
    assert.equal(service.listBackgroundTasks().tasks[0].state, 'running');
    assert.deepEqual(await refreshed, { groups, checkedCount });
    const task = service.listBackgroundTasks().tasks.find(({ type }) => type === 'duplicates');
    assert.equal(task.state, 'completed');
    assert.deepEqual(task.progress, { done: 3, total: 3, unit: '文件' });
  });
});

test('cleanup excludes confirmed AppleDouble files from new and cached results but keeps ordinary dot-underscore files', async () => {
  await withService(async ({ root, repository, service }) => {
    const folder = join(root, 'sidecars');
    await mkdir(folder);
    const sidecar = Buffer.alloc(42);
    sidecar.writeUInt32BE(0x00051607, 0);
    sidecar.writeUInt32BE(0x00020000, 4);
    sidecar.writeUInt16BE(1, 24);
    sidecar.writeUInt32BE(9, 26);
    sidecar.writeUInt32BE(38, 30);
    sidecar.writeUInt32BE(4, 34);
    const sidecars = ['._photo-a.jpg', '._photo-b.jpg'];
    const ordinary = ['._ordinary-a.jpg', '._ordinary-b.jpg'];
    await Promise.all([...sidecars.map((name) => writeFile(join(folder, name), sidecar)),
      ...ordinary.map((name) => writeFile(join(folder, name), Buffer.alloc(sidecar.length, 1)))]);
    service.mutateGraph((graph) => graph.addNode({ id: 'local', type: 'folder', name: 'local' }));
    service.setNodeConfig('local', { root: folder });
    try {
      const scanned = await service.scanNode('local');
      assert.deepEqual(scanned.map(({ name, metadata }) => [name, metadata.appleDouble]),
        [...ordinary.map((name) => [name, false]), ...sidecars.map((name) => [name, true])]);

      // Simulate an older per-node index and duplicate snapshot without classifications.
      const index = await CalculateRepository.open(join(folder, '.cubby', 'node.sqlite'));
      try {
        index.upsertFiles('local', scanned.map((file) => ({ ...file, mediaType: 'image', metadata: {} })), 'legacy', { catalogScope: 'direct' });
      } finally {
        index.close();
      }
      const files = service.listFiles({ nodeId: 'local', kind: 'file' });
      const groups = [sidecars, ordinary].map((names, i) => {
        const members = files.filter(({ name }) => names.includes(name));
        return { id: `group-${i}`, algorithm: 'sha256', digest: members[0].contentHash, size: sidecar.length,
          files: members, cleanupUnavailable: null };
      });
      repository.saveDuplicateCache({
        id: 'legacy-duplicates', nodeId: null, nodes: [['local', { root: folder }]], checkedAt: '2026-01-01T00:00:00Z',
        checkedCount: 4, totalGroups: 2, totalFiles: 4, reclaimable: sidecar.length * 2,
      }, groups);
      const tasks = service.listBackgroundTasks().tasks.length;
      await service.filterCachedAppleDouble(null);
      const cache = service.duplicateResultsPage();
      assert.equal(cache.checkedCount, 2);
      assert.equal(cache.totalGroups, 1);
      assert.equal(cache.reclaimable, sidecar.length);
      assert.equal(cache.checkedAt, '2026-01-01T00:00:00Z');
      assert.deepEqual(cache.groups[0].files.map(({ name }) => name), ordinary);
      assert.equal(service.duplicateResultsPage('legacy-duplicates'), null);
      assert.equal(service.listBackgroundTasks().tasks.length, tasks);

      for (const file of files) {
        service.saveMediaAnalysis({ fileId: file.id, analysis: {
          type: 'image', media: { width: 100, height: 100 }, embedding: { model: 'test-clip', vector: [1, 0] },
          tags: { items: [{ name: '屏幕截图', score: 0.9 }] },
        } });
      }
      for (const category of ['large', 'screenshots', 'quality']) {
        const page = await service.refreshCleanup({ category, nodeId: 'local', minBytes: 1, offset: 0, limit: 40 });
        assert.equal(page.total, 2);
        assert.deepEqual(page.files.map(({ name }) => name).sort(), ordinary);
      }
      const refreshed = await service.refreshDuplicates();
      assert.equal(refreshed.checkedCount, 2);
      assert.deepEqual(refreshed.groups[0].files.map(({ name }) => name), ordinary);
      assert.deepEqual(await readFile(join(folder, sidecars[0])), sidecar);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('global catalog excludes confirmed AppleDouble sidecars but keeps ordinary dot-underscore files', async () => {
  await withService(async ({ root, service }) => {
    const folder = join(root, 'catalog-sidecars');
    await mkdir(folder);
    const sidecar = Buffer.alloc(42);
    sidecar.writeUInt32BE(0x00051607, 0);
    sidecar.writeUInt32BE(0x00020000, 4);
    sidecar.writeUInt16BE(1, 24);
    sidecar.writeUInt32BE(9, 26);
    sidecar.writeUInt32BE(38, 30);
    sidecar.writeUInt32BE(4, 34);
    const sidecars = ['._photo-a.jpg', '._photo-b.jpg'];
    const ordinary = ['._ordinary-a.jpg', '._ordinary-b.jpg'];
    await Promise.all([...sidecars.map((name) => writeFile(join(folder, name), sidecar)),
      ...ordinary.map((name) => writeFile(join(folder, name), Buffer.alloc(sidecar.length, 1)))]);
    service.mutateGraph((graph) => graph.addNode({ id: 'local', type: 'folder', name: 'local' }));
    service.setNodeConfig('local', { root: folder });
    service.clipQueryEncoder = async () => null;
    try {
      await service.scanNode('local');
      const page = await service.browseCatalog({ offset: 0, limit: 20 });
      assert.equal(page.total, ordinary.length);
      assert.deepEqual(page.files.map(({ name }) => name).sort(), [...ordinary].sort());
      const search = await service.searchCatalog({ query: 'photo', mediaType: null, match: 'filename', limit: 20 });
      assert.deepEqual(search.files, []);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('cleanup Finder location is resolved from the owning local index and rejects paths outside the folder', async () => {
  await withService(async ({ root, service }) => {
    const folder = join(root, '清理目录');
    await mkdir(folder);
    const path = join(folder, '照片 1.jpg');
    const outside = join(root, 'outside.jpg');
    await writeFile(path, 'photo');
    await writeFile(outside, 'other photo');
    for (const id of ['owner', 'other']) {
      service.mutateGraph((graph) => graph.addNode({ id, type: 'folder', name: id }));
      service.setNodeConfig(id, { root: id === 'owner' ? folder : root });
    }
    try {
      const [file] = await service.scanNode('owner');
      assert.equal(await service.resolveCleanupFileLocation('owner', file.id), path);
      await assert.rejects(service.resolveCleanupFileLocation('other', file.id), /文件清单记录已失效/);
      await rm(path);
      await symlink(outside, path);
      await assert.rejects(service.resolveCleanupFileLocation('owner', file.id), /不可访问/);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('duplicate checks compare only the selected node and keep that scope in paged results', async () => {
  await withService(async ({ repository, service }) => {
    for (const [id, name] of [['a', '主库'], ['b', '备份库'], ['empty', '未建清单']]) {
      service.mutateGraph((graph) => graph.addNode({ id, name, type: 'folder' }));
    }
    for (const [id, count] of [['a', 6], ['b', 1]]) {
      repository.upsertFiles(id, Array.from({ length: count }, (_, index) => {
        const name = `${id}-${index}.txt`;
        return { id: name, name, path: name, kind: 'file', size: 10, md5: 'same-content' };
      }), 'fixture', { catalogScope: 'direct' });
    }
    assert.deepEqual(new Set((await service.duplicateNodes()).map(({ id }) => id)), new Set(['a', 'b']));
    assert.equal(service.duplicateResultsPage(), null);
    assert.equal(service.listBackgroundTasks().tasks.length, 0);
    assert.throws(() => service.refreshDuplicates('empty'), /文件清单不可用/);

    const checking = service.refreshDuplicates('a');
    assert.throws(() => service.refreshDuplicates('b'), /正在检查另一个范围/);
    await checking;
    const page = service.duplicateResultsPage(null, 0, 'a');
    assert.equal(page.nodeId, 'a');
    assert.equal(page.checkedCount, 6);
    assert.equal(page.totalGroups, 1);
    assert.equal(page.groups[0].totalFiles, 6);
    assert.equal(service.duplicateGroupPage(page.snapshotId, page.groups[0].id, 5).files[0].name, 'a-5.txt');
    assert.ok(service.listBackgroundTasks().tasks.some(({ type, nodeId }) => type === 'duplicates' && nodeId === 'a'));

    await service.refreshDuplicates('b');
    assert.equal(service.duplicateResultsPage(null, 0, 'b').totalGroups, 0);
    await service.refreshDuplicates();
    assert.equal(service.duplicateResultsPage().nodeId, null);
    assert.equal(service.duplicateResultsPage().groups[0].totalFiles, 7);
    assert.equal(service.duplicateResultsPage(page.snapshotId).totalFiles, 6);
    await service.refreshDuplicates('a');
    assert.equal(service.duplicateResultsPage(page.snapshotId), null);
  });
});

test('duplicate progress counts only fingerprinted files and exposes partial progress', async () => {
  await withService(async ({ repository, service }) => {
    const nodeId = 'progress-fixture';
    service.mutateGraph((graph) => graph.addNode({ id: nodeId, name: '进度测试', type: 'folder' }));
    repository.upsertFiles(nodeId, Array.from({ length: 1202 }, (_, index) => {
      const path = `file-${String(index).padStart(4, '0')}`;
      return { id: path, name: path, path, kind: 'file', size: 5, md5: index < 1200 ? `${index}` : null };
    }), 'fixture', { catalogScope: 'direct' });
    const states = [];
    const check = service.refreshDuplicates(nodeId);
    for (let iteration = 0; iteration < 30; iteration += 1) {
      const status = service.duplicateProgress();
      if (!status) break;
      states.push(status);
      await nextTurn();
    }
    assert.equal((await check).checkedCount, 1200);
    assert.equal(states[0].phase, '统计可检查文件');
    assert.ok(states.some(({ phase, progress }) => phase === '比对文件指纹'
      && progress.done > 0 && progress.done < 1200 && progress.total === 1200));
    assert.ok(states.some(({ phase, progress }) => phase === '整理重复组' && progress.done === 1200 && progress.total === 1200));
    assert.equal(service.duplicateProgress(), null);
    assert.deepEqual(service.listBackgroundTasks().tasks[0].progress, { done: 1200, total: 1200, unit: '文件' });
  });
});

test('duplicate result pages bound both group count and large groups without running a new check', async () => {
  await withService(async ({ repository, service }) => {
    service.mutateGraph((graph) => graph.addNode({ id: 'archive', name: '档案库', type: 'folder' }));
    const files = Array.from({ length: 535 }, (_, index) => {
      const name = `copy-${String(index).padStart(3, '0')}.jpg`;
      return { id: name, name, path: name, kind: 'file', size: 7, md5: index < 513 ? 'shared' : `pair-${Math.floor((index - 513) / 2)}` };
    });
    files.push(...['tail-a', 'tail-b'].map((name) => ({ id: name, name, path: name, kind: 'file', size: 7, md5: 'tail' })));
    repository.upsertFiles('archive', files, 'fixture');
    assert.equal(service.duplicateResultsPage(), null);
    await service.refreshDuplicates();
    const first = service.duplicateResultsPage();
    assert.equal(first.totalGroups, 13);
    assert.equal(first.totalFiles, 537);
    assert.equal(first.reclaimable, (537 - 13) * 7);
    assert.equal(first.groups.length, 12);
    assert.equal(first.groups[0].totalFiles, 513);
    assert.equal(first.groups[0].files.length, 5);
    assert.ok(first.groups[0].files.every(({ nodeName }) => nodeName === '档案库'));
    const last = service.duplicateGroupPage(first.snapshotId, first.groups[0].id, 510);
    assert.deepEqual(last.files.map(({ name }) => name), ['copy-510.jpg', 'copy-511.jpg', 'copy-512.jpg']);
    const next = service.duplicateResultsPage(first.snapshotId, 12);
    assert.equal(next.groups.length, 1);
    assert.equal(next.offset, 12);
    assert.equal(service.listBackgroundTasks().tasks.length, 1);
    await service.refreshDuplicates();
    assert.equal(service.duplicateResultsPage(first.snapshotId), null);
  });
});

test('saved duplicate groups sort by reclaimable space across filtered pages and after deleting a copy', async () => {
  await withService(async ({ repository, service }) => {
    service.mutateGraph((graph) => graph.addNode({ id: 'archive', name: '档案库', type: 'folder' }));
    const entries = [];
    const add = (id, md5, mediaType, size = 10) => entries.push({ id, name: id, path: id, kind: 'file', size, md5, mediaType });
    for (let index = 0; index < 13; index += 1) {
      const name = `clip-${String(index).padStart(2, '0')}`;
      for (const suffix of ['a', 'b']) add(`${name}-${suffix}.mp4`, name, 'video');
    }
    for (const suffix of ['a', 'b', 'c', 'd']) add(`many-${suffix}.mp4`, 'many', 'video', 4);
    add('picture.jpg', 'mixed', 'image', 16);
    add('picture.txt', 'mixed', null, 16);
    repository.upsertFiles('archive', entries, 'fixture', { catalogScope: 'direct' });
    await service.refreshDuplicates();
    const all = service.duplicateResultsPage();
    assert.equal(all.totalGroups, 15);
    assert.deepEqual(all.groups.slice(0, 2).map(({ size, totalFiles }) => (totalFiles - 1) * size), [16, 12]);
    const videos = service.duplicateResultsPage(null, 0, null, 'video');
    assert.equal(videos.snapshotId, all.snapshotId);
    assert.equal(videos.totalGroups, 14);
    assert.equal(videos.totalFiles, 30);
    assert.equal(videos.reclaimable, 142);
    assert.equal(videos.groups.length, 12);
    assert.equal(videos.groups[0].files[0].name, 'many-a.mp4');
    const tail = service.duplicateResultsPage(videos.snapshotId, 12, null, 'video');
    assert.deepEqual(tail.groups.map(({ files }) => files[0].name), ['clip-11-a.mp4', 'clip-12-a.mp4']);
    const images = service.duplicateResultsPage(null, 0, null, 'image');
    const other = service.duplicateResultsPage(null, 0, null, 'other');
    assert.deepEqual(images.groups, other.groups);
    assert.deepEqual(images.groups[0].files.map(({ name }) => name), ['picture.jpg', 'picture.txt']);

    repository.updateDuplicateCachesAfterDeletion(new Set(['many-d.mp4']), () => 'updated-snapshot');
    const updated = service.duplicateResultsPage(null, 0, null, 'video');
    assert.equal(updated.reclaimable, 138);
    assert.equal(updated.groups[0].files[0].name, 'clip-00-a.mp4');
    const updatedTail = service.duplicateResultsPage(updated.snapshotId, 12, null, 'video');
    assert.deepEqual(updatedTail.groups.map(({ files }) => files[0].name), ['clip-12-a.mp4', 'many-a.mp4']);
    assert.equal(service.listBackgroundTasks().tasks.length, 1);
  });
});

async function duplicateCleanupFixture(root, service, count = 8) {
  const folder = join(root, 'copies');
  await mkdir(folder);
  const names = Array.from({ length: count }, (_, index) => `${index}.txt`);
  await Promise.all(names.map((name) => writeFile(join(folder, name), 'same contents')));
  service.mutateGraph((graph) => graph.addNode({ id: 'copies', name: '临时副本', type: 'folder' }));
  service.setNodeConfig('copies', { root: folder });
  await service.scanNode('copies');
  await service.refreshDuplicates();
  const page = service.duplicateResultsPage();
  return {
    folder, names,
    request: { snapshotId: page.snapshotId, groupId: page.groups[0].id, baseId: page.groups[0].files[0].id, copyCount: count - 1 },
  };
}

test('duplicate cleanup deletes every copy across pages and removes it from the file index', async () => {
  await withService(async ({ root, service }) => {
    const { folder, names, request } = await duplicateCleanupFixture(root, service);
    await assert.rejects(service.keepDuplicateBase({ ...request, copyCount: 4 }), { code: 'DUPLICATE_CLEANUP_CONFLICT' });
    const result = await service.keepDuplicateBase(request);
    assert.equal(result.deletedCount, 7);
    assert.equal(result.remainingCount, 0);
    assert.equal(result.stopped, null);
    assert.equal(result.page.totalGroups, 0);
    assert.equal(result.page.checkedCount, 1);
    assert.equal(await readFile(join(folder, names[0]), 'utf8'), 'same contents');
    for (const name of names.slice(1)) await assert.rejects(readFile(join(folder, name)), { code: 'ENOENT' });
    assert.deepEqual(service.getNodeDatabase('copies').files.map(({ name }) => name), [names[0]]);
    await assert.rejects(service.keepDuplicateBase(request), { code: 'DUPLICATE_CLEANUP_CONFLICT' });
  });
});

test('single cleanup can delete the displayed baseline and updates all cached scopes without scanning', async () => {
  await withService(async ({ root, service }) => {
    const { folder, names } = await duplicateCleanupFixture(root, service, 3);
    await service.refreshDuplicates('copies');
    const page = service.duplicateResultsPage(null, 0, 'copies', 'other');
    const group = page.groups[0];
    const file = group.files[0];
    const tasks = service.listBackgroundTasks().tasks.length;
    const request = { nodeId: file.nodeId, fileId: file.id, version: file.deleteVersion, snapshotId: page.snapshotId, groupId: group.id };
    assert.deepEqual(await service.deleteCleanupFile(request), { warning: null });
    await assert.rejects(readFile(join(folder, file.path)), { code: 'ENOENT' });
    for (const name of names.filter((name) => name !== file.name)) {
      assert.equal(await readFile(join(folder, name), 'utf8'), 'same contents');
    }
    assert.equal(service.duplicateResultsPage(page.snapshotId), null);
    assert.equal(service.duplicateResultsPage(null, 0, 'copies', 'other').totalFiles, 2);
    assert.equal(service.duplicateResultsPage().totalFiles, 2);
    assert.equal(service.listBackgroundTasks().tasks.length, tasks);
    service.closeNodeIndexes();
  });
});

test('single cleanup rejects a replaced file and deletes only the selected candidate from the cached listing', async () => {
  await withService(async ({ root, service }) => {
    const { folder } = await duplicateCleanupFixture(root, service, 3);
    const query = { category: 'large', nodeId: 'copies', offset: 0, limit: 40, minBytes: 1, refresh: false };
    const { files: [changed, selected, neighbor] } = await service.refreshCleanup(query);
    const request = (file) => ({ nodeId: file.nodeId, fileId: file.id, version: file.deleteVersion });
    await rm(join(folder, changed.path));
    await symlink(join(folder, neighbor.path), join(folder, changed.path));
    await assert.rejects(service.deleteCleanupFile(request(changed)), /文件或目录已改变/);
    assert.equal(await readFile(join(folder, neighbor.path), 'utf8'), 'same contents');
    await assert.rejects(service.deleteCleanupFile({ ...request(selected), version: '0'.repeat(64) }), /文件记录已改变/);
    assert.deepEqual(await service.deleteCleanupFile(request(selected)), { warning: null });
    await assert.rejects(readFile(join(folder, selected.path)), { code: 'ENOENT' });
    assert.equal((await service.cachedCleanup(query)).total, 2);
    assert.equal(service.duplicateResultsPage().totalFiles, 2);
    service.closeNodeIndexes();
  });
});

test('duplicate cache survives reopen and cleanup updates both the node and global results', async () => {
  await withService(async ({ root, database, service }) => {
    const { folder, names, request: globalRequest } = await duplicateCleanupFixture(root, service);
    await service.refreshDuplicates('copies');
    const first = service.duplicateResultsPage(null, 0, 'copies');
    service.closeNodeIndexes();
    const reopened = await CalculateRepository.open(database);
    const restored = new CalculateService(reopened);
    try {
      assert.deepEqual(restored.duplicateResultsPage(null, 0, 'copies'), first);
      assert.equal(restored.duplicateResultsPage().snapshotId, globalRequest.snapshotId);
      assert.equal(restored.duplicateGroupPage(first.snapshotId, first.groups[0].id, 5).files.length, 3);
      assert.equal(restored.listBackgroundTasks().tasks.filter(({ type }) => type === 'duplicates').length, 2);

      const outcome = await restored.keepDuplicateBase({ ...globalRequest, snapshotId: first.snapshotId });
      assert.equal(outcome.deletedCount, 7);
      assert.equal(outcome.page.totalGroups, 0);
      assert.equal(outcome.page.checkedAt, first.checkedAt);
      assert.equal(restored.duplicateResultsPage().totalGroups, 0);
      assert.equal(restored.duplicateResultsPage(globalRequest.snapshotId), null);
      assert.equal(await readFile(join(folder, names[0]), 'utf8'), 'same contents');
    } finally {
      restored.closeNodeIndexes();
      reopened.close();
    }
  });
});

test('a missing baseline prevents deletion and changed copies stop cleanup with accurate counts', async () => {
  await withService(async ({ root, service }) => {
    const { folder, names, request } = await duplicateCleanupFixture(root, service, 4);
    await rm(join(folder, names[0]));
    await assert.rejects(service.keepDuplicateBase(request), /无法确认基准文件.*未删除任何文件/);
    for (const name of names.slice(1)) assert.equal(await readFile(join(folder, name), 'utf8'), 'same contents');
    await writeFile(join(folder, names[0]), 'same contents');
    await writeFile(join(folder, names[2]), 'new! contents');
    const result = await service.keepDuplicateBase(request);
    assert.equal(result.deletedCount, 1);
    assert.equal(result.remainingCount, 2);
    assert.equal(result.stopped.path, names[2]);
    assert.match(result.stopped.message, /内容已改变/);
    assert.equal(result.page.groups[0].totalFiles, 3);
    await assert.rejects(readFile(join(folder, names[1])), { code: 'ENOENT' });
    assert.equal(await readFile(join(folder, names[2]), 'utf8'), 'new! contents');
    assert.equal(await readFile(join(folder, names[3]), 'utf8'), 'same contents');
  });
});

test('duplicate cleanup does not follow a replacement symlink', async () => {
  await withService(async ({ root, service }) => {
    const { folder, names, request } = await duplicateCleanupFixture(root, service, 2);
    const copy = join(folder, names[1]);
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'same contents');
    await rm(copy);
    await symlink(outside, copy);
    const result = await service.keepDuplicateBase(request);
    assert.equal(result.deletedCount, 0);
    assert.equal(result.remainingCount, 1);
    assert.equal(await realpath(copy), await realpath(outside));
    assert.equal(await readFile(outside, 'utf8'), 'same contents');
  });
});

test('background history survives restart and unfinished work becomes interrupted', async () => {
  await withService(async ({ database, repository, service }) => {
    await service.refreshDuplicates();
    const finished = service.listBackgroundTasks().tasks[0];
    repository.saveBackgroundTask({ ...finished, id: 'unfinished', state: 'running' });
    const reopened = await CalculateRepository.open(database);
    try {
      const restored = new CalculateService(reopened).listBackgroundTasks().tasks;
      assert.deepEqual(restored.find(({ id }) => id === finished.id), finished);
      assert.equal(restored.find(({ id }) => id === 'unfinished').state, 'interrupted');
    } finally {
      reopened.close();
    }
  });
});

test('node content browsing and database lifecycle are exposed separately', async () => {
  await withService(async ({ root, service }) => {
    const folderRoot = join(root, 'library');
    await mkdir(join(folderRoot, 'photos'), { recursive: true });
    await writeFile(join(folderRoot, 'notes.txt'), 'notes');
    await writeFile(join(folderRoot, 'photos', 'cover.jpg'), 'image');
    service.mutateGraph((graph) => graph.addNode({
      id: 'library',
      type: 'folder',
      name: 'Library',
    }));
    service.setNodeConfig('library', { root: folderRoot });

    const rootContent = await service.listNodeContent('library');
    assert.equal(rootContent.path, '');
    assert.deepEqual(rootContent.entries.map((entry) => entry.name), ['photos', 'notes.txt']);
    const nestedContent = await service.listNodeContent('library', 'photos');
    assert.equal(nestedContent.entries[0].path, join('photos', 'cover.jpg'));

    assert.deepEqual(service.getNodeDatabase('library').summary, {
      entries: 0,
      files: 0,
      directories: 0,
      bytes: 0,
      fingerprintedFiles: 0,
      contentHashedFiles: 0,
      mediaFiles: 0,
      embeddedFiles: 0,
      embeddingVectors: 0,
      classifiedFiles: 0,
      tags: 0,
    });
    assert.equal(service.getNodeDatabase('library').exists, false);

    const database = await service.updateNodeDatabase('library');
    assert.equal(database.exists, true);
    assert.equal(database.summary.entries, 2);
    assert.equal(database.summary.files, 1);
    assert.equal(database.summary.directories, 1);
    assert.equal(database.summary.fingerprintedFiles, 1);
    assert.equal(database.summary.contentHashedFiles, 1);
    assert.equal(database.summary.mediaFiles, 0);
    assert.equal(database.summary.embeddingVectors, 0);
    assert.ok(database.updatedAt);
  });
});

test('empty node database records a completed scan', async () => {
  await withService(async ({ root, service }) => {
    const folderRoot = join(root, 'empty');
    await mkdir(folderRoot);
    service.mutateGraph((graph) => graph.addNode({
      id: 'empty',
      type: 'folder',
      name: 'Empty',
    }));
    service.setNodeConfig('empty', { root: folderRoot });

    const database = await service.updateNodeDatabase('empty');
    assert.equal(database.exists, true);
    assert.equal(database.summary.entries, 0);
    assert.deepEqual(database.files, []);
  });
});

test('browsing saves root and child listings to their own databases and updates the topology', async () => {
  await withService(async ({ root, service }) => {
    const folder = join(await realpath(root), 'library');
    await mkdir(join(folder, 'album'), { recursive: true });
    await writeFile(join(folder, 'album', 'photo.jpg'), 'photo');
    await writeFile(join(folder, 'notes.txt'), 'notes');
    service.mutateGraph((graph) => graph.addNode({ id: 'library', type: 'folder', name: 'Library' }));
    service.setNodeConfig('library', { root: folder });
    const browse = (path) => service.listNodeContent('library', path, { saveInventory: true });

    const first = await browse();
    assert.equal(first.inventoryError, undefined);
    assert.equal(first.inventory.summary.files, 1);
    assert.equal(first.inventory.summary.fingerprintedFiles, 0);
    const [album] = service.directoryTopologies().library.entries;
    const child = await browse('album');
    assert.equal(child.inventoryError, undefined);
    assert.equal(child.inventory.nodeId, album.id);
    assert.equal(child.inventory.files[0].path, 'photo.jpg');
    assert.equal(service.directoryTopologies().library.entries[0].indexStats.imageFiles, 1);
    assert.equal(service.getNodeDatabase('library').summary.mediaFiles, 0);

    const { id } = child.inventory.files[0];
    await service.saveAndPersistMediaAnalysis({
      fileId: id, analysis: { type: 'image', embedding: { model: 'test-clip', vector: [1, 0] }, tags: { items: [] } },
    });
    const filled = await service.updateNodeDatabase(album.id);
    assert.equal(filled.summary.fingerprintedFiles, 1);
    assert.equal(filled.summary.embeddedFiles, 1, 'adding a fingerprint preserves analysis of unchanged content');
    assert.equal((await browse('album')).inventory.scanId, filled.scanId);

    await writeFile(join(folder, 'album', 'photo.jpg'), 'changed photo');
    const refreshed = await browse('album');
    assert.equal(refreshed.inventory.summary.fingerprintedFiles, 0);
    assert.equal(refreshed.inventory.summary.embeddedFiles, 0);
    await rm(join(folder, 'album'), { recursive: true, force: true });
    await mkdir(join(folder, 'new-album'));
    await rm(join(folder, 'notes.txt'));
    assert.equal((await browse()).inventory.summary.files, 0);
    assert.deepEqual(service.directoryTopologies().library.entries.map(({ path }) => path), ['new-album']);
  });
});

test('browsing Baidu saves all pages once and keeps the previous listing if a later page fails', async () => {
  await withService(async ({ repository }) => {
    const pages = [];
    let fail = false;
    const service = new CalculateService(repository, {
      baiduProviderFactory: () => ({
        status: async () => ({ state: 'authorized', root: '/files' }),
        list: async (dir, { start = 0 } = {}) => {
          pages.push(start);
          if (fail && start) throw new Error('第二页读取失败');
          return { dir, root: '/files', hasMore: start === 0, list: [{
            path: `${dir}/file-${start}.txt`, server_filename: `file-${start}.txt`, isdir: 0, size: 1, md5: 'hash',
          }] };
        },
        stat: async () => { throw Object.assign(new Error('不存在'), { code: 'BAIDU_NOT_FOUND' }); },
        upload: async () => assert.fail('browsing must not upload a snapshot'),
      }),
    });
    try {
      repository.createBaiduConnection({
        id: 'auth', name: 'Cloud', config: { token: { access_token: 'example', authorized_paths: ['/files'] } },
      });
      service.mutateGraph((graph) => graph.addNode({ id: 'cloud', type: 'baidu', name: 'Cloud' }));
      service.setNodeConfig('cloud', { connectionId: 'auth', rootPath: '/files' });
      const browse = () => service.listNodeContent('cloud', null, { saveInventory: true });
      const first = await browse();
      assert.equal(first.inventoryError, undefined);
      assert.deepEqual(pages, [0, 1]);
      assert.equal(first.entries.length, 2);
      assert.equal(first.inventory.summary.fingerprintedFiles, 2);
      assert.equal(first.inventory.cloudSyncReadiness, null);
      assert.equal(first.inventory.cloudSync, null);
      assert.equal((await service.publishNodeIndex('cloud')).cloudSync, null);
      fail = true;
      await assert.rejects(browse(), /第二页读取失败/);
      assert.equal(service.getNodeDatabase('cloud').scanId, first.inventory.scanId);
      assert.equal(service.getNodeDatabase('cloud').summary.files, 2);
      assert.equal(service.listBackgroundTasks().tasks.some(({ type }) => type === 'publish'), false);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('browsing and refreshing an unchanged directory do not wait for active media analysis', async () => {
  await withService(async ({ root, repository }) => {
    const folder = join(await realpath(root), 'library');
    await mkdir(folder);
    await writeFile(join(folder, 'photo.jpg'), 'photo');
    let entered, release;
    const analyzing = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const service = new CalculateService(repository, {
      clipAnalyzer: async () => {
        entered();
        await gate;
        return [{ type: 'image', embedding: { model: 'test-clip', vector: [1, 0] } }];
      },
    });
    service.mutateGraph((graph) => graph.addNode({ id: 'library', type: 'folder', name: 'Library' }));
    service.setNodeConfig('library', { root: folder });
    const page = (saveInventory = false, start = 0) =>
      service.listNodeContentPage('library', null, { start, limit: 1, saveInventory });
    const done = async (id) => {
      for (let i = 0; i < 100; i++) {
        const task = service.listBackgroundTasks().tasks.find((row) => row.id === id);
        if (['completed', 'failed'].includes(task?.state)) return task;
        await delay(10);
      }
      assert.fail('inventory did not finish');
    };
    try {
      const first = await page();
      assert.equal(first.entries[0].name, 'photo.jpg');
      assert.equal(first.inventoryTaskId, undefined);
      assert.equal(service.getNodeDatabase('library').exists, false);
      const saved = await done((await page(true)).inventoryTaskId);
      assert.equal(saved.state, 'completed', saved.error);
      await service.updateNodeDatabase('library');
      const before = service.getNodeDatabase('library');
      await service.startMediaAnalysis('library', { mediaType: 'image' });
      await analyzing;

      assert.equal((await page()).inventoryTaskId, undefined);
      assert.equal((await page(false, 1)).inventoryTaskId, undefined);
      const unchanged = await done((await page(true)).inventoryTaskId);
      assert.equal(unchanged.state, 'completed', unchanged.error);
      assert.equal(service.getNodeDatabase('library').scanId, before.scanId);
      assert.equal(service.getMediaAnalysisStatus('library', 'image').state, 'running');

      await writeFile(join(folder, 'notes.txt'), 'notes');
      const changed = await page(true);
      assert.equal((await page(true)).inventoryTaskId, changed.inventoryTaskId);
      release();
      await service.waitForMediaAnalysis('library', 'image');
      assert.equal((await done(changed.inventoryTaskId)).state, 'completed');
      const after = service.getNodeDatabase('library');
      assert.notEqual(after.scanId, before.scanId);
      assert.equal(after.summary.files, 2);
      assert.equal(after.summary.embeddedFiles, 1);
    } finally {
      release();
      await service.waitForMediaAnalysis('library', 'image');
      service.closeNodeIndexes();
    }
  });
});

test('directory pages stay bounded and do not wait for or replace a failed full cloud inventory', async () => {
  await withService(async ({ repository }) => {
    const entries = Array.from({ length: 160 }, (_, i) => ({
      path: `/files/file-${i}.txt`, server_filename: `file-${i}.txt`, isdir: 0, size: 1, md5: 'hash',
    }));
    let blockLater = false;
    let release;
    let laterStarted;
    const requested = new Promise((resolve) => { laterStarted = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const service = new CalculateService(repository, {
      baiduProviderFactory: () => ({
        status: async () => ({ state: 'authorized', root: '/files' }),
        list: async (dir, { start = 0, limit = 200 } = {}) => {
          if (blockLater && start === 81) {
            laterStarted();
            await gate;
            throw new Error('后续页面失败');
          }
          return { dir, root: '/files', hasMore: false, list: entries.slice(start, start + limit) };
        },
        stat: async () => { throw Object.assign(new Error('不存在'), { code: 'BAIDU_NOT_FOUND' }); },
        upload: async () => assert.fail('directory browsing must not upload a snapshot'),
      }),
    });
    const task = async (taskId) => {
      for (let i = 0; i < 100; i++) {
        const data = service.listBackgroundTasks().tasks.find(({ id }) => id === taskId);
        if (data && ['failed', 'completed'].includes(data.state)) return data;
        await delay(10);
      }
      assert.fail('inventory task did not finish');
    };
    try {
      repository.createBaiduConnection({
        id: 'auth', name: 'Cloud', config: { token: { access_token: 'example', authorized_paths: ['/files'] } },
      });
      service.mutateGraph((graph) => graph.addNode({ id: 'cloud', type: 'baidu', name: 'Cloud' }));
      service.setNodeConfig('cloud', { connectionId: 'auth', rootPath: '/files' });
      const browse = (start = 0, saveInventory = true) => service.listNodeContentPage('cloud', null, {
        start, limit: 80, saveInventory,
      });
      const initial = await browse();
      assert.equal(initial.entries.length, 80);
      assert.equal(initial.nextStart, 80);
      assert.equal((await task(initial.inventoryTaskId)).state, 'completed');
      const indexed = await service.getNodeContentIndex('cloud', initial.entries.map(({ path }) => path));
      assert.equal(indexed.summary.files, 160);
      assert.equal(indexed.files.length, 80);
      assert.equal(indexed.cloudSync, null);
      const cachedLast = await service.listNodeContentPage('cloud', null, {
        start: 80, limit: 80, saveInventory: false, cachedOnly: true,
      });
      assert.equal(cachedLast.cached, true);
      assert.equal(cachedLast.entries.length, 80);
      assert.equal(cachedLast.nextStart, null);
      assert.equal(cachedLast.inventoryTaskId, undefined);

      // Read the next UI page while the second page of the background refresh is blocked.
      blockLater = true;
      const refreshing = await browse();
      await requested;
      const last = await browse(80, false);
      assert.equal(last.entries.length, 80);
      assert.equal(last.nextStart, null);
      assert.equal(last.entries[0].path, entries[80].path);
      assert.equal(service.getNodeDatabase('cloud').scanId, indexed.scanId);
      release();
      assert.equal((await task(refreshing.inventoryTaskId)).state, 'failed');
      assert.equal(service.getNodeDatabase('cloud').scanId, indexed.scanId);
      assert.equal(service.getNodeDatabase('cloud').summary.files, 160);
    } finally {
      release();
      service.closeNodeIndexes();
    }
  });
});

test('local folders can scan and analyze both media types with a cached index', async () => {
  await withService(async ({ root, repository, service }) => {
    const folder = join(root, 'source-folder');
    await mkdir(folder);
    // A regular file at the sidecar location makes it unwritable as a directory.
    const blocked = join(folder, '.cubby');
    await writeFile(blocked, 'leave this untouched');
    await writeFile(join(folder, 'image.jpg'), 'image');
    await writeFile(join(folder, 'video.mp4'), 'video');
    const child = join(folder, 'child');
    await mkdir(child);
    await writeFile(join(child, 'nested.jpg'), 'nested image');
    await writeFile(join(child, 'nested.mp4'), 'nested video');
    service.clipAnalyzer = async (paths) => paths.map((path) => path.endsWith('.jpg')
      ? { type: 'image', embedding: { model: 'test-clip', vector: [1, 0] } }
      : { type: 'video', embedding: { model: 'test-clip' }, keyframes: [{ embedding: { vector: [0, 1] } }] });

    const { node } = await service.createManagedNode({ type: 'folder' }, { root: folder });
    const indexed = await service.updateNodeDatabase(node.id);
    assert.equal(indexed.summary.files, 2);
    const eligible = (database) => database.files.filter((file) => file.analysisEligible).map((file) => file.path).sort();
    assert.deepEqual(eligible(indexed), ['image.jpg', 'video.mp4']);
    assert.equal(indexed.summary.embeddingVectors, 0);
    for (const mediaType of ['image', 'video']) {
      assert.equal((await service.startMediaAnalysis(node.id, { mediaType })).total, 1);
      assert.equal((await service.waitForMediaAnalysis(node.id, mediaType)).succeeded, 1);
    }
    assert.deepEqual(service.getNodeDatabase(node.id).files.map(({ path }) => path), ['child', 'image.jpg', 'video.mp4']);
    await service.waitForDirectoryDiscovery(node.id);
    const [childNode] = service.directoryTopologies()[node.id].entries;
    assert.equal((await service.nodeStatus(childNode.id)).root, await realpath(child));
    assert.equal((await service.loadNodeDatabase(childNode.id)).exists, false);
    await assert.rejects(readFile(join(child, '.cubby', 'node.sqlite')), { code: 'ENOENT' });
    assert.deepEqual(eligible(await service.updateNodeDatabase(childNode.id)), ['nested.jpg', 'nested.mp4']);
    assert.equal((await service.nodeStatus(childNode.id)).indexStats.files, 2);
    assert.equal((await service.startMediaAnalysis(childNode.id, { mediaType: 'image' })).total, 1);
    assert.equal((await service.waitForMediaAnalysis(childNode.id, 'image')).succeeded, 1);
    const childDb = new CalculateRepository(join(child, '.cubby', 'node.sqlite'));
    assert.deepEqual(childDb.listFiles({ nodeId: childNode.id }).map(({ path }) => path), ['nested.jpg', 'nested.mp4']);
    assert.equal(childDb.getNodeComputeIndex(childNode.id).summary.embeddingVectors, 1);
    childDb.close();
    assert.equal(await readFile(blocked, 'utf8'), 'leave this untouched');
    service.closeNodeIndexes();
    const restarted = new CalculateService(repository, { clipAnalyzer: null });
    try {
      assert.equal(restarted.getNodeDatabase(node.id).summary.embeddedFiles, 2);
      assert.equal((await restarted.nodeStatus(node.id)).indexStats.files, 2);
      assert.equal((await restarted.loadNodeDatabase(childNode.id)).summary.embeddingVectors, 1);
      assert.equal((await restarted.browseCatalog({ limit: 20, offset: 0 })).total, 4);
    } finally {
      restarted.closeNodeIndexes();
    }
  });
});

test('file indexing does not run CLIP; explicit analysis persists embeddings and tags', async () => {
  await withService(async ({ root, repository }) => {
    const folderRoot = join(root, 'media');
    await mkdir(folderRoot);
    await writeFile(join(folderRoot, 'photo.jpg'), 'image');
    const analyzedPaths = [];
    const service = new CalculateService(repository, {
      clipAnalyzer: async (paths) => {
        analyzedPaths.push(...paths);
        return paths.map((path) => ({
          schema_version: '1.0',
          type: 'image',
          media: { path, width: 640, height: 480 },
          embedding: {
            model: 'chinese-clip-vit-b16-int8',
            dim: 3,
            normalized: true,
            encoding: 'float32',
            vector: [1, 0, 0],
          },
          tags: {
            model: 'chinese-clip-vit-b16-int8',
            items: [{ name: '照片', score: 0.8, category: '媒体' }],
          },
        }));
      },
    });
    service.mutateGraph((graph) => graph.addNode({
      id: 'media',
      type: 'folder',
      name: 'Media',
    }));
    service.setNodeConfig('media', { root: folderRoot });

    const filesOnly = await service.updateNodeDatabase('media');
    assert.equal(filesOnly.summary.embeddingVectors, 0);
    assert.deepEqual(analyzedPaths, []);
    assert.equal((await service.startMediaAnalysis('media', { mediaType: 'video' })).total, 0);
    await service.waitForMediaAnalysis('media', 'video');
    assert.equal((await service.startMediaAnalysis('media', { mediaType: 'image' })).state, 'running');
    assert.equal((await service.waitForMediaAnalysis('media', 'image')).succeeded, 1);
    const task = service.listBackgroundTasks().tasks.find(({ type, mediaType }) => type === 'media_analysis' && mediaType === 'image');
    assert.equal(task.state, 'completed');
    assert.deepEqual(task.progress, { done: 1, total: 1, unit: '文件' });
    assert.equal(service.getMediaAnalysisStatus('media', 'video').total, 0);
    const database = service.getNodeDatabase('media');
    assert.deepEqual(analyzedPaths, [join(folderRoot, 'photo.jpg')]);
    assert.equal(database.summary.fingerprintedFiles, 1);
    assert.equal(database.summary.embeddedFiles, 1);
    assert.equal(database.summary.embeddingVectors, 1);
    assert.equal(database.summary.classifiedFiles, 1);
    assert.equal(database.summary.tags, 1);
    assert.equal(database.models[0].id, 'chinese-clip-vit-b16-int8');
    assert.equal(database.files[0].index.tags[0].name, '照片');
  });
});

test('starting pending media runs both types once and skips files already analyzed', async () => {
  await withService(async ({ root, repository }) => {
    const folder = join(await realpath(root), 'card-media');
    await mkdir(folder);
    for (const name of ['existing.jpg', 'pending.jpg', 'pending.mp4']) await writeFile(join(folder, name), name);
    const calls = [];
    let releaseImage;
    const imageGate = new Promise((resolve) => { releaseImage = resolve; });
    const service = new CalculateService(repository, {
      clipAnalyzer: async (paths) => {
        calls.push(...paths);
        if (paths.some((path) => path.endsWith('pending.jpg'))) await imageGate;
        return paths.map((path) => path.endsWith('.jpg')
          ? { type: 'image', embedding: { model: 'clip-test', vector: [1, 0] } }
          : { type: 'video', embedding: { model: 'clip-test' }, keyframes: [{ embedding: { vector: [0, 1] } }] });
      },
    });
    try {
      service.mutateGraph((graph) => graph.addNode({ id: 'media', type: 'folder', name: 'Media' }));
      service.setNodeConfig('media', { root: folder });
      const database = await service.updateNodeDatabase('media');
      await service.saveAndPersistMediaAnalysis({
        fileId: database.files.find(({ name }) => name === 'existing.jpg').id,
        analysis: { type: 'image', embedding: { model: 'clip-test', vector: [1, 0] } },
      });
      const results = await Promise.all([service.startPendingMediaAnalysis('media'), service.startPendingMediaAnalysis('media')]);
      assert.deepEqual(results, [{ started: ['image', 'video'] }, { started: ['image', 'video'] }]);
      assert.equal(service.getMediaAnalysisStatus('media', 'video'), null);
      releaseImage();
      for (let i = 0; i < 100 && service.getMediaAnalysisStatus('media', 'video')?.state !== 'completed'; i++) await delay(10);
      assert.equal(service.getMediaAnalysisStatus('media', 'video')?.succeeded, 1);
      assert.deepEqual(calls, [join(folder, 'pending.jpg'), join(folder, 'pending.mp4')]);
      assert.equal(service.getNodeDatabase('media').indexStats.analyzedFiles, 3);
      assert.deepEqual(await service.startPendingMediaAnalysis('media'), { started: [] });
    } finally {
      releaseImage();
      await service.waitForMediaAnalysis('media', 'image');
      service.closeNodeIndexes();
    }
  });
});

test('CLIP runs at the 300 MB boundary and skips larger files without removing them from inventory', async () => {
  await withService(async ({ root, service }) => {
    const folder = join(await realpath(root), 'media-size-limit');
    const boundary = 300 * 1024 ** 2;
    await mkdir(folder);
    for (const [name, size] of [['boundary.jpg', boundary], ['large.jpg', boundary + 1], ['large.mp4', boundary + 1]]) {
      const path = join(folder, name);
      await writeFile(path, '');
      await truncate(path, size);
    }
    const calls = [];
    service.clipAnalyzer = async (paths) => {
      calls.push(...paths);
      return paths.map(() => ({ type: 'image', embedding: { model: 'test-clip', vector: [1, 0] } }));
    };
    service.mutateGraph((graph) => graph.addNode({ id: 'media', type: 'folder', name: 'Media' }));
    service.setNodeConfig('media', { root: folder });
    try {
      const database = await service.updateNodeDatabase('media');
      assert.equal(database.indexStats.fingerprintedFiles, 3);
      assert.equal(database.indexStats.mediaFiles, 3);
      assert.equal(database.indexStats.analysisEligibleFiles, 1);
      const paths = ['boundary.jpg', 'large.jpg', 'large.mp4'];
      const panel = await service.getNodeContentIndex('media', paths);
      assert.deepEqual(panel.pendingMediaTypes, ['image']);
      assert.deepEqual(panel.files.map(({ analysisEligible }) => analysisEligible), [true, false, false]);
      const content = await service.listNodeContentPage('media', '', { start: 0, limit: 10 });
      assert.deepEqual(content.entries.map(({ analysisEligible }) => analysisEligible), [true, false, false]);

      await service.startMediaAnalysis('media', { mediaType: 'video' });
      const video = await service.waitForMediaAnalysis('media', 'video');
      assert.equal(video.total, 0);
      assert.deepEqual(video.failures, []);
      assert.deepEqual(await service.startPendingMediaAnalysis('media'), { started: ['image'] });
      const image = await service.waitForMediaAnalysis('media', 'image');
      assert.equal(image.total, 1);
      assert.equal(image.succeeded, 1);
      assert.deepEqual(image.failures, []);
      assert.deepEqual(calls, [join(folder, 'boundary.jpg')]);
      assert.equal(service.getNodeDatabase('media').indexStats.analyzedFiles, 1);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('Photos checks an unknown original size before requesting an image preview for CLIP', async () => {
  await withService(async ({ root, service }) => {
    const requests = [];
    service.nodeIndexCacheRoot = join(root, 'photos-cache');
    service.photosBridge = {
      async request(operation, { destination } = {}) {
        if (operation === 'status') return { authorization: 'authorized' };
        if (operation === 'list') return { entries: [{ assetId: 'large/image', name: 'large.jpg', mediaType: 'image' }] };
        requests.push(operation);
        const path = `${destination}.jpg`;
        await writeFile(path, '');
        await truncate(path, 300 * 1024 ** 2 + 1);
        return path;
      },
    };
    service.clipAnalyzer = () => assert.fail('oversized original must not reach CLIP');
    try {
      const { node } = await service.createManagedNode({ type: 'photos' }, {});
      await service.scanNode(node.id);
      await service.startMediaAnalysis(node.id, { mediaType: 'image' });
      const analysis = await service.waitForMediaAnalysis(node.id, 'image');
      assert.equal(analysis.state, 'completed');
      assert.equal(analysis.total, 0);
      assert.deepEqual(analysis.failures, []);
      await service.scanNode(node.id);
      const { files, indexStats } = service.getNodeDatabase(node.id);
      assert.equal(files[0].size, 300 * 1024 ** 2 + 1);
      assert.equal(indexStats.mediaFiles, 1);
      assert.equal(indexStats.analysisEligibleFiles, 0);
      assert.deepEqual(await service.startPendingMediaAnalysis(node.id), { started: [] });
      assert.deepEqual(requests, ['export']);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('CLIP analysis excludes confirmed AppleDouble files from new and old catalogs', async () => {
  await withService(async ({ root, repository, service }) => {
    const folder = join(root, 'media-sidecars');
    await mkdir(folder);
    const sidecar = Buffer.alloc(42);
    sidecar.writeUInt32BE(0x00051607, 0);
    sidecar.writeUInt32BE(0x00020000, 4);
    sidecar.writeUInt16BE(1, 24);
    sidecar.writeUInt32BE(9, 26);
    sidecar.writeUInt32BE(38, 30);
    sidecar.writeUInt32BE(4, 34);
    const existing = '._known.jpg';
    const legacy = '._legacy.mov';
    const picture = '._real.png';
    await Promise.all([
      writeFile(join(folder, existing), sidecar),
      writeFile(join(folder, legacy), sidecar),
      writeFile(join(folder, picture), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4xQAAAAASUVORK5CYII=', 'base64')),
    ]);
    service.mutateGraph((graph) => graph.addNode({ id: 'media', type: 'folder', name: 'Media' }));
    service.setNodeConfig('media', { root: folder });
    const scanned = await service.scanNode('media');
    assert.equal(scanned.find(({ name }) => name === existing).mediaType, null);
    assert.equal(scanned.find(({ name }) => name === legacy).mediaType, null);
    assert.equal(scanned.find(({ name }) => name === picture).mediaType, 'image');
    assert.equal(service.getNodeDatabase('media').indexStats.mediaFiles, 1);
    service.closeNodeIndexes();

    const index = await CalculateRepository.open(join(folder, '.cubby', 'node.sqlite'));
    try {
      index.upsertFiles('media', scanned.map((file) => {
        if (file.name === existing) return { ...file, mediaType: 'image' };
        if (file.name === legacy) return { ...file, mediaType: 'video', metadata: {} };
        return { ...file, metadata: {} };
      }), 'legacy');
      index.upsertMedia({
        fileId: scanned.find(({ name }) => name === existing).id,
        type: 'image', modelId: 'test-clip', frames: [{ vector: [1, 0, 0] }],
      });
    } finally {
      index.close();
    }
    const oldFailure = (path) => ({ path, id: scanned.find(({ name }) => name === path).id, message: 'CLIP 分析失败' });
    const oldStatus = (mediaType, paths) => repository.setStateMeta(`media-analysis:media:${mediaType}`, JSON.stringify({
      state: 'completed', phase: null, current: null, total: paths.length, succeeded: 0, failures: paths.map(oldFailure),
    }));
    oldStatus('image', [existing, picture]);
    oldStatus('video', [legacy]);

    const analyzed = [];
    const restarted = new CalculateService(repository, {
      clipAnalyzer: async (paths) => {
        analyzed.push(...paths);
        return paths.map(() => ({ type: 'image', embedding: { model: 'chinese-clip-vit-b16-int8', vector: [1, 0, 0] } }));
      },
    });
    try {
      const panel = await restarted.getNodeContentIndex('media', [existing, legacy, picture]);
      assert.equal(panel.files[0].analysisEligible, false);
      assert.equal(panel.files[0].index.clipVectors, 0);
      assert.equal(restarted.getMediaAnalysisStatus('media', 'image').total, 1);
      assert.deepEqual(restarted.getMediaAnalysisStatus('media', 'image').failures, [oldFailure(picture)]);

      assert.equal((await restarted.startMediaAnalysis('media', { mediaType: 'video', retry: true })).total, 0);
      assert.deepEqual((await restarted.waitForMediaAnalysis('media', 'video')).failures, []);
      assert.equal((await restarted.startMediaAnalysis('media', { mediaType: 'image', retry: true })).total, 1);
      assert.equal((await restarted.waitForMediaAnalysis('media', 'image')).succeeded, 1);
      assert.deepEqual(analyzed, [join(folder, picture)]);
      const updated = await restarted.getNodeContentIndex('media', [existing, legacy, picture]);
      assert.deepEqual(updated.pendingMediaTypes, []);
      assert.equal(updated.summary.files, 3);
      assert.equal(updated.summary.mediaFiles, 1);
      assert.equal(updated.indexStats.analyzedFiles, 1);
      assert.equal(updated.indexStats.mediaFiles, 1);
      assert.equal(updated.files[1].analysisEligible, false);
    } finally {
      restarted.closeNodeIndexes();
    }
  });
});

test('a cached folder index writes back only when complete and can retry without repeating analysis', async () => {
  await withService(async ({ root, repository, service }) => {
    const folder = join(root, 'cached-media');
    const cacheRoot = join(root, 'index-cache');
    await mkdir(folder);
    await mkdir(cacheRoot);
    await writeFile(join(folder, 'first.jpg'), 'first photo');
    await writeFile(join(folder, 'second.jpg'), 'second photo');
    service.mutateGraph((graph) => graph.addNode({ id: 'cached', type: 'folder', name: 'Cached' }));
    service.setNodeConfig('cached', { root: folder });
    await service.updateNodeDatabase('cached');
    service.closeNodeIndexes();
    const directory = join(folder, '.cubby');
    const destination = join(directory, 'node.sqlite');
    const cache = join(cacheRoot, `folder-${createHash('sha256').update(folder).digest('hex')}.sqlite`);
    await rename(destination, cache);
    await rm(directory, { recursive: true });
    const outside = join(root, 'unrelated');
    await mkdir(outside);
    await symlink(outside, directory);

    let allowSecond = false;
    let calls = 0;
    const restarted = new CalculateService(repository, {
      nodeIndexCacheRoot: cacheRoot,
      clipAnalyzer: async (paths) => {
        calls++;
        if (!allowSecond && paths.includes(join(folder, 'second.jpg'))) throw new Error('second unavailable');
        return paths.map(() => ({ type: 'image', embedding: { model: 'test-clip', vector: [1, 0] } }));
      },
    });
    try {
      await restarted.startMediaAnalysis('cached', { mediaType: 'image' });
      assert.equal((await restarted.waitForMediaAnalysis('cached', 'image')).succeeded, 1);
      const partial = await restarted.publishNodeIndex('cached');
      assert.equal(partial.cloudSyncReadiness, 'media');
      assert.equal(restarted.listBackgroundTasks().tasks.some(({ type }) => type === 'publish'), false);
      await assert.rejects(readFile(destination), { code: 'ENOENT' });

      allowSecond = true;
      await restarted.startMediaAnalysis('cached', { mediaType: 'image', retry: true });
      assert.equal((await restarted.waitForMediaAnalysis('cached', 'image')).succeeded, 1);
      const failed = await restarted.getNodeContentIndex('cached', []);
      assert.equal(failed.cloudSync, 'error');
      assert.equal(failed.indexStats.analyzedFiles, 2);
      await assert.rejects(readFile(join(outside, 'node.sqlite')), { code: 'ENOENT' });

      const beforeRetry = calls;
      await rm(directory);
      await mkdir(directory);
      const foreign = await CalculateRepository.open(destination);
      foreign.setStateMeta('node_id', 'another-node');
      foreign.close();
      assert.equal((await restarted.publishNodeIndex('cached')).cloudSyncError.code, 'LOCAL_INDEX_TARGET_CHANGED');
      assert.equal(CalculateRepository.readStoredNodeId(destination), 'another-node');
      await rm(directory, { recursive: true });
      const writtenBack = await restarted.publishNodeIndex('cached');
      assert.equal(writtenBack.cloudSync, null, JSON.stringify(writtenBack.cloudSyncError));
      assert.equal(calls, beforeRetry);
      assert.equal(CalculateRepository.readIndexedFileStats(destination, 'cached').analyzedFiles, 2);

      const fileId = restarted.getNodeDatabase('cached').files[0].id;
      await restarted.saveAndPersistMediaAnalysis({
        fileId, type: 'image', modelId: 'test-clip', frames: [{ vector: [0, 1] }],
        tags: [{ name: '照片', score: 0.9 }],
      });
      const written = await CalculateRepository.open(destination);
      try {
        assert.deepEqual(written.getNodeComputeIndex('cached').files[fileId].tags.map(({ name }) => name), ['照片']);
      } finally {
        written.close();
      }
    } finally {
      restarted.closeNodeIndexes();
    }
    // Existing complete caches from before writeback was introduced have no publish marker.
    await rm(directory, { recursive: true });
    repository.setStateMeta(`local-index:${cache}`, '');
    let automaticAnalyses = 0;
    const scheduled = new CalculateService(repository, {
      nodeIndexCacheRoot: cacheRoot, automaticScheduling: true,
      clipAnalyzer: async () => { automaticAnalyses++; throw new Error('saved analysis should be reused'); },
    });
    try {
      scheduled.startAutomaticInventory();
      for (let attempt = 0; attempt < 240 && repository.getStateMeta(`local-index:${cache}`) !== 'completed'; attempt++) {
        await delay(25);
      }
      assert.equal(repository.getStateMeta(`local-index:${cache}`), 'completed');
      assert.equal(automaticAnalyses, 0);
      assert.equal(CalculateRepository.readIndexedFileStats(destination, 'cached').analyzedFiles, 2);
    } finally {
      const scans = [...scheduled.directoryRuns.values()].map(({ done }) => done);
      scheduled.stopDirectoryDiscoveries();
      await Promise.allSettled(scans);
      scheduled.closeNodeIndexes();
    }
  });
});

test('folder node owns its database and reuses it after reconnect', async () => {
  await withService(async ({ root, repository, service }) => {
    const folderRoot = join(root, 'portable-drive');
    await mkdir(folderRoot);
    await writeFile(join(folderRoot, 'photo.jpg'), 'first image');
    service.mutateGraph((graph) => graph.addNode({
      id: 'portable',
      type: 'folder',
      name: 'Portable',
    }));
    service.setNodeConfig('portable', { root: folderRoot });

    let analyses = 0;
    service.clipAnalyzer = async (paths) => {
      analyses += paths.length;
      return paths.map((path) => ({
        schema_version: '1.0',
        type: 'image',
        media: { path },
        embedding: {
          model: 'chinese-clip-portable',
          dim: 3,
          normalized: true,
          encoding: 'float32',
          vector: [1, 0, 0],
        },
        tags: {
          model: 'chinese-clip-portable',
          items: [{ name: '照片', score: 0.9, category: '媒体' }],
        },
      }));
    };

    await service.updateNodeDatabase('portable');
    await service.startMediaAnalysis('portable', { mediaType: 'image' });
    await service.waitForMediaAnalysis('portable', 'image');
    const first = service.getNodeDatabase('portable');
    assert.equal(first.summary.entries, 1);
    assert.equal(first.summary.embeddingVectors, 1);
    assert.equal(analyses, 1);
    assert.deepEqual(repository.listFiles({ nodeId: 'portable' }), []);

    const sidecar = join(folderRoot, '.cubby', 'node.sqlite');
    const portableRepository = new CalculateRepository(sidecar);
    try {
      assert.equal(portableRepository.getStateMeta('database_role'), 'node-index');
      assert.equal(portableRepository.getStateMeta('node_id'), 'portable');
      assert.equal(portableRepository.listFiles({ nodeId: 'portable' }).length, 1);
    } finally {
      portableRepository.close();
    }

    const renamed = service.updateNode('portable', { id: 'portable-media', name: '影像库' });
    assert.equal(renamed.name, '影像库');
    assert.deepEqual(service.getNodeConfig(renamed.id), { root: folderRoot });
    assert.equal(service.getNodeDatabase(renamed.id).files[0].id, first.files[0].id);
    assert.equal(service.getNodeDatabase(renamed.id).summary.embeddingVectors, 1);
    service.closeNodeIndexes();
    const reconnected = new CalculateService(repository, {
      clipAnalyzer: async () => {
        analyses += 1;
        throw new Error('unchanged media must reuse its existing CLIP index');
      },
    });
    assert.equal(reconnected.getNodeDatabase(renamed.id).summary.embeddingVectors, 1);
    const repeated = await reconnected.createManagedNode({ type: 'folder' }, { root: folderRoot });
    assert.equal(repeated.node.id, renamed.id);
    assert.equal(repeated.node.name, '影像库');
    const unchanged = await reconnected.updateNodeDatabase(renamed.id);
    assert.equal(unchanged.summary.entries, 1);
    assert.equal(unchanged.summary.embeddingVectors, 1);
    assert.equal((await reconnected.startMediaAnalysis(renamed.id, { mediaType: 'image' })).total, 0);
    await reconnected.waitForMediaAnalysis(renamed.id, 'image');
    assert.equal(analyses, 1);

    reconnected.clipAnalyzer = async (paths) => {
      analyses += paths.length;
      return paths.map((path) => ({
        schema_version: '1.0',
        type: 'image',
        media: { path },
        embedding: {
          model: 'chinese-clip-portable',
          dim: 3,
          normalized: true,
          encoding: 'float32',
          vector: [0, 1, 0],
        },
        tags: {
          model: 'chinese-clip-portable',
          items: [{ name: '更新', score: 0.8, category: '状态' }],
        },
      }));
    };
    await writeFile(join(folderRoot, 'photo.jpg'), 'changed image content');
    assert.equal((await reconnected.updateNodeDatabase(renamed.id)).summary.embeddingVectors, 0);
    await reconnected.startMediaAnalysis(renamed.id, { mediaType: 'image' });
    await reconnected.waitForMediaAnalysis(renamed.id, 'image');
    const changed = reconnected.getNodeDatabase(renamed.id);
    assert.equal(analyses, 2);
    assert.equal(changed.summary.entries, 1);
    assert.equal(changed.summary.embeddingVectors, 1);
    assert.equal(changed.files[0].index.tags[0].name, '更新');
    reconnected.closeNodeIndexes();
  });
});

test('folder node can be configured after its graph definition is created', async () => {
  await withService(async ({ root, service }) => {
    const folderRoot = join(root, 'configured-later');
    await mkdir(folderRoot);
    service.mutateGraph((graph) => graph.addNode({
      id: 'configured-later',
      type: 'folder',
      name: 'Configured later',
    }));
    const status = await service.configureNode('configured-later', { root: folderRoot });
    assert.equal(status.state, 'ready');
    assert.equal(status.root, folderRoot);
  });
});

test('managed node creation validates access before adding to graph', async () => {
  await withService(async ({ root, repository }) => {
    const service = new CalculateService(repository);
    await assert.rejects(
      service.createManagedNode(
        { id: 'missing', type: 'folder', name: 'Missing', role: 'both' },
        { root: join(root, 'missing') },
      ),
      (error) => error.code === 'GRAPH_INVALID_NODE',
    );
    assert.deepEqual(service.graph.listNodes(), []);

    const folderRoot = join(root, 'managed');
    await mkdir(folderRoot);
    const result = await service.createManagedNode(
      { id: 'ignored', type: 'folder', name: 'Ignored' },
      { root: folderRoot },
    );
    const canonicalRoot = await realpath(folderRoot);
    const expectedId = createHash('sha256').update(canonicalRoot).digest('hex');
    assert.equal(result.status.state, 'ready');
    assert.equal(result.node.id, expectedId);
    assert.equal(result.node.role, 'both');
    assert.equal(result.node.name, 'managed');
    assert.deepEqual(service.getNodeConfig(expectedId), { root: canonicalRoot });
  });
});

test('creating a folder node discovers real subdirectories without creating file records', async () => {
  await withService(async ({ root, repository, service }) => {
    const source = join(root, 'source');
    await mkdir(join(source, 'Photos', 'Travel'), { recursive: true });
    await mkdir(join(source, 'Photos', '.cubby', 'internal'), { recursive: true });
    await mkdir(join(root, 'outside'));
    await symlink(join(root, 'outside'), join(source, 'linked-folder'));
    await writeFile(join(source, 'Photos', 'cover.jpg'), 'media');
    const { node } = await service.createManagedNode({ type: 'folder' }, { root: source });
    await service.waitForDirectoryDiscovery(node.id);
    const directories = service.directoryTopologies()[node.id];
    assert.deepEqual({ ...directories, entries: directories.entries.map(({ path, parentPath, name }) => ({ path, parentPath, name })) }, {
      state: 'ready',
      entries: [
        { path: 'Photos', parentPath: '', name: 'Photos' },
        { path: 'Photos/Travel', parentPath: 'Photos', name: 'Travel' },
      ],
      error: null,
    });
    assert.deepEqual(service.snapshot().nodes.map(({ id }) => id), [node.id]);
    assert.deepEqual(service.snapshot().edges, []);
    assert.equal(service.getNodeDatabase(node.id).exists, false);
    await assert.rejects(readFile(join(source, '.cubby', 'node.sqlite')), { code: 'ENOENT' });
    const renamed = service.updateNode(node.id, { id: 'library' });
    assert.deepEqual(new CalculateService(repository).directoryTopologies(), { [renamed.id]: directories });
  });
});

test('local browsing and discovery skip macOS volume metadata but keep ordinary hidden files', async () => {
  await withService(async ({ root, repository, service }) => {
    const source = join(root, 'disk');
    await mkdir(join(source, '.Spotlight-V100', 'Store'), { recursive: true });
    await mkdir(join(source, '.Trashes'));
    await mkdir(join(source, '.user-folder'));
    await writeFile(join(source, '.user-file'), 'keep');
    const { node } = await service.createManagedNode({ type: 'folder' }, { root: source });
    await service.waitForDirectoryDiscovery(node.id);
    const topology = service.directoryTopologies()[node.id];
    assert.equal(topology.state, 'ready');
    assert.deepEqual(topology.entries.map(({ path }) => path), ['.user-folder']);
    const first = await service.listNodeContentPage(node.id, null, { start: 0, limit: 1 });
    assert.deepEqual(first.entries.map(({ name }) => name), ['.user-folder']);
    const last = await service.listNodeContentPage(node.id, null, { start: first.nextStart, limit: 1 });
    assert.deepEqual(last.entries.map(({ name }) => name), ['.user-file']);
    assert.equal(last.nextStart, null);
    await assert.rejects(
      service.listNodeContentPage(node.id, '.Spotlight-V100', { start: 0, limit: 1, saveInventory: true }),
      /macOS 系统目录不纳入节点文件清单/,
    );

    const error = 'EPERM: operation not permitted, scandir disk/.Spotlight-V100';
    repository.saveDirectoryTopology(node.id, {
      state: 'partial', entries: [...topology.entries,
        { path: '.Spotlight-V100', parentPath: '', name: '.Spotlight-V100' }],
      error, inventoryErrors: { '.Spotlight-V100': error, '.user-folder': '普通目录不可读' },
    });
    const restored = new CalculateService(repository).directoryTopologies()[node.id];
    assert.deepEqual(restored.entries.map(({ path }) => path), ['.user-folder']);
    assert.deepEqual(restored.inventoryErrors, { '.user-folder': '普通目录不可读' });
    assert.equal(restored.error, '普通目录不可读');
  });
});

test('rescanning a legacy recursive database moves existing analysis to the child database', async () => {
  await withService(async ({ root, service }) => {
    const source = join(root, 'legacy');
    const child = join(source, 'album');
    await mkdir(child, { recursive: true });
    await mkdir(join(source, '.cubby'));
    const { node } = await service.createManagedNode({ type: 'folder' }, { root: source });
    const old = new CalculateRepository(join(source, '.cubby', 'node.sqlite'));
    old.initializeNodeIndex(node);
    old.upsertFiles(node.id, [{
      id: 'legacy-photo', path: 'album/photo.jpg', name: 'photo.jpg', kind: 'file',
      md5: 'old-md5', mediaType: 'image', size: 50,
    }], 'legacy-scan');
    old.upsertMedia({
      fileId: 'legacy-photo', type: 'image', modelId: 'test-clip', algorithm: 'clip',
      frames: [{ vector: [1, 0] }], tags: [{ name: '旅行', score: 0.9 }],
    });
    old.close();
    await service.waitForDirectoryDiscovery(node.id);
    const [album] = service.directoryTopologies()[node.id].entries;
    assert.deepEqual((await service.updateNodeDatabase(node.id)).files.map(({ path }) => path), ['album']);
    const migrated = await service.loadNodeDatabase(album.id);
    assert.equal(migrated.files[0].path, 'photo.jpg');
    assert.equal(migrated.files[0].md5, 'old-md5');
    assert.equal(migrated.files[0].index.clipVectors, 1);
    assert.equal(migrated.files[0].index.tags[0].name, '旅行');
    assert.equal((await service.browseCatalog({ limit: 20, offset: 0 })).total, 1);
  });
});

test('automatic local inventory indexes roots and children, including empty directories, and skips unchanged files', async () => {
  await withService(async ({ root, repository, service: setup }) => {
    const source = join(root, 'automatic');
    await mkdir(join(source, 'album', 'empty'), { recursive: true });
    await writeFile(join(source, 'root.txt'), 'root file');
    await writeFile(join(source, 'album', 'photo.jpg'), 'image');
    await writeFile(join(source, 'album', 'video.mp4'), 'video');
    await writeFile(join(source, 'album', 'zz-note.txt'), 'note');
    const { node } = await setup.createManagedNode({ type: 'folder' }, { root: source });
    await setup.waitForDirectoryDiscovery(node.id);
    const service = new CalculateService(repository, {
      automaticInventory: true,
      clipAnalyzer: () => assert.fail('inventory must not start media analysis'),
    });
    try {
      service.startAutomaticInventory();
      await service.waitForDirectoryDiscovery(node.id);
      const tree = service.directoryTopologies()[node.id];
      assert.equal(tree.state, 'ready');
      assert.deepEqual(tree.inventoryErrors, {});
      assert.deepEqual({ ...tree.rootIndexStats }, { files: 1, bytes: 9, fingerprintedFiles: 1, imageFiles: 0, videoFiles: 0, mediaFiles: 0, mediaBytes: 0, analysisEligibleFiles: 0, analyzedFiles: 0 });
      const [album, empty] = tree.entries;
      assert.deepEqual({ ...album.indexStats }, { files: 3, bytes: 14, fingerprintedFiles: 3, imageFiles: 1, videoFiles: 1, mediaFiles: 2, mediaBytes: 10, analysisEligibleFiles: 2, analyzedFiles: 0 });
      assert.deepEqual({ ...empty.indexStats }, { files: 0, bytes: 0, fingerprintedFiles: 0, imageFiles: 0, videoFiles: 0, mediaFiles: 0, mediaBytes: 0, analysisEligibleFiles: 0, analyzedFiles: 0 });
      assert.deepEqual(service.listFiles({ nodeId: node.id, kind: 'file' }).map(({ name }) => name), ['root.txt']);
      const [photo] = service.listFiles({ nodeId: album.id, kind: 'file' });
      assert.equal(photo.md5, createHash('md5').update('image').digest('hex'));
      for (const modelId of ['test-clip-v1', 'test-clip-v2']) {
        service.saveMediaAnalysis({
          fileId: photo.id, modelId,
          frames: [{ frameIndex: 0, vector: [1, 0] }, { frameIndex: 1, vector: [0, 1] }],
        });
      }
      const analyzedTree = service.directoryTopologies()[node.id];
      assert.equal(analyzedTree.rootIndexStats.analyzedFiles, 0);
      assert.equal(analyzedTree.entries[0].indexStats.analyzedFiles, 1);
      assert.equal(analyzedTree.entries[0].indexStats.mediaFiles, 2);
      const scan = service.getNodeDatabase(album.id).scanId;
      await service.startDirectoryDiscovery(node.id);
      assert.equal(service.getNodeDatabase(album.id).scanId, scan);
      await writeFile(join(source, 'album', 'photo.jpg'), 'new image');
      await service.startDirectoryDiscovery(node.id);
      assert.notEqual(service.getNodeDatabase(album.id).scanId, scan);
      assert.equal(service.listFiles({ nodeId: album.id, kind: 'file' })[0].md5,
        createHash('md5').update('new image').digest('hex'));
      assert.equal(service.directoryTopologies()[node.id].entries[0].indexStats.analyzedFiles, 0);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('automatic scheduling limits listings to three and keeps each directory’s phases in order', async () => {
  await withService(async ({ root, repository, service: setup }) => {
    for (let n = 0; n < 6; n++) {
      const source = join(root, `scheduled-${n}`);
      const target = n === 5 ? join(source, 'child') : source;
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'photo.jpg'), `image-${n}`);
      await writeFile(join(target, 'video.mp4'), `video-${n}`);
      await setup.createManagedNode({ type: 'folder' }, { root: source });
    }
    for (const { id } of setup.graph.listNodes()) await setup.waitForDirectoryDiscovery(id);

    let release;
    const listingGate = new Promise((resolve) => { release = resolve; });
    const active = () => repository.listBackgroundTasks(true);
    const observations = [];
    const inspect = (stage, directory) => observations.push({
      stage, directory, count: active().filter(({ type }) => type === (stage === 'md5' ? 'fingerprint' : 'media_analysis')).length,
    });
    const service = new CalculateService(repository, {
      automaticScheduling: true,
      registry: { create(...args) {
        const node = setup.registry.create(...args);
        const list = node.list.bind(node);
        node.list = async (...params) => { await listingGate; return list(...params); };
        const fingerprint = node.fingerprint.bind(node);
        node.fingerprint = async (...params) => { inspect('md5', args[0].config.root); return fingerprint(...params); };
        return node;
      } },
      clipAnalyzer: async (paths) => paths.map((path) => {
        const image = path.endsWith('.jpg');
        inspect(image ? 'image' : 'video', posix.dirname(path));
        return image
          ? { type: 'image', embedding: { model: 'test-clip', vector: [1, 0] }, tags: { items: [{ name: '旅行', score: 0.9 }] } }
          : { type: 'video', embedding: { model: 'test-clip' }, keyframes: [{ embedding: { vector: [0, 1] } }] };
      }),
    });
    const until = async (predicate) => {
      for (let n = 0; n < 240; n++) {
        if (predicate()) return;
        await delay(25);
      }
      assert.fail('后台任务未在测试时限内达到预期状态');
    };
    try {
      service.startAutomaticInventory();
      await until(() => active().length === 3);
      assert.ok(active().every(({ type }) => type === 'inventory'));
      assert.equal(observations.length, 0);
      release();
      await until(() => repository.listBackgroundTasks().filter(({ type, mediaType, state }) =>
        type === 'media_analysis' && mediaType === 'video' && state === 'completed').length === 6 && !active().length);
      assert.equal(observations.length, 24);
      assert.ok(observations.every(({ count }) => count <= 3));
      const byDirectory = Map.groupBy(observations, ({ directory }) => directory);
      assert.equal(byDirectory.size, 6);
      for (const phases of byDirectory.values()) {
        assert.deepEqual(phases.map(({ stage }) => stage), ['md5', 'md5', 'image', 'video']);
      }
      const [child] = Object.values(service.directoryTopologies()).flatMap(({ entries }) => entries);
      assert.equal(service.getNodeDatabase(child.id).summary.classifiedFiles, 1);
      assert.equal(service.getNodeDatabase(child.id).indexStats.analyzedFiles, 2);
    } finally {
      const scans = [...service.directoryRuns.values()].map(({ done }) => done);
      service.stopDirectoryDiscoveries();
      release();
      await Promise.allSettled(scans);
      service.closeNodeIndexes();
    }
  });
});

test('inventory, MD5 and CLIP reach their own limits at the same time', async () => {
  await withService(async ({ root, repository, service: setup }) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const service = new CalculateService(repository, {
      automaticScheduling: true,
      registry: { create(definition, dependencies) {
        const node = setup.registry.create(definition, dependencies);
        const list = node.list.bind(node);
        node.list = async (...args) => {
          if (definition.id.startsWith('list-')) await gate;
          return list(...args);
        };
        const hash = node.fingerprint.bind(node);
        node.fingerprint = async (...args) => {
          if (definition.id.startsWith('md5-')) await gate;
          return hash(...args);
        };
        return node;
      } },
      clipAnalyzer: async (paths) => {
        await gate;
        return paths.map(() => ({ type: 'image', embedding: { model: 'test-clip', vector: [1, 0] } }));
      },
    });
    const add = async (id, filename) => {
      const folder = join(root, id);
      await mkdir(folder);
      await writeFile(join(folder, filename), id);
      service.mutateGraph((graph) => graph.addNode({ id, name: id, type: 'folder' }));
      service.setNodeConfig(id, { root: await realpath(folder) });
      service.refreshDirectoryDiscovery(id);
    };
    const running = (type) => repository.listBackgroundTasks(true)
      .filter((task) => task.type === type && task.state === 'running').length;
    const until = async (predicate) => {
      for (let n = 0; n < 240; n++) {
        if (predicate()) return;
        await delay(25);
      }
      assert.fail('后台任务未在测试时限内达到预期状态');
    };
    try {
      for (let n = 0; n < 4; n++) await add(`clip-${n}`, 'photo.jpg');
      service.startAutomaticInventory();
      await until(() => running('media_analysis') === 3
        && repository.listBackgroundTasks().filter(({ type, state }) => type === 'fingerprint' && state === 'completed').length === 4);
      for (let n = 0; n < 6; n++) await add(`md5-${n}`, 'file.txt');
      await until(() => running('fingerprint') === 3 && !running('inventory'));
      for (let n = 0; n < 4; n++) await add(`list-${n}`, 'file.txt');
      await until(() => running('inventory') === 3 && running('fingerprint') === 3 && running('media_analysis') === 3);
      assert.equal(repository.listBackgroundTasks(true).length, 9);
      const waitingId = Array.from({ length: 4 }, (_, i) => `clip-${i}`).find((id) =>
        !repository.listBackgroundTasks(true).some((task) => task.nodeId === id));
      assert.ok(waitingId);
      assert.equal((await service.startMediaAnalysis(waitingId, { mediaType: 'image' })).phase, 'waiting');
      assert.equal(running('media_analysis'), 3);
      assert.ok(repository.listBackgroundTasks(true).some(({ nodeId, state }) => nodeId === waitingId && state === 'pending'));
      release();
      assert.equal((await service.waitForMediaAnalysis(waitingId, 'image')).succeeded, 1);
      await until(() => repository.listBackgroundTasks().filter(({ type, state }) =>
        type === 'inventory' && state === 'completed').length === 14 && !repository.listBackgroundTasks(true).length
        && service.getNodeDatabase('list-3').indexStats.fingerprintedFiles === 1);
    } finally {
      service.stopDirectoryDiscoveries();
      release();
      await Promise.allSettled([...service.mediaAnalysisRuns.values()].map(({ done }) => done));
      await until(() => !repository.listBackgroundTasks(true).length);
      service.closeNodeIndexes();
    }
  });
});

test('ready directories reach media analysis while a sibling and another root are still listing', async () => {
  await withService(async ({ root, repository, service: setup }) => {
    const base = await realpath(root);
    const sources = [join(base, 'branching'), join(base, 'slow-root')];
    await mkdir(sources[1]);
    const children = ['a', 'b', 'c', 'd', 'e'];
    for (const child of children) {
      await mkdir(join(sources[0], child), { recursive: true });
      await writeFile(join(sources[0], child, child === 'a' ? 'a.jpg' : `${child}.txt`), child);
    }
    for (const source of sources) await setup.createManagedNode({ type: 'folder' }, { root: source });
    for (const { id } of setup.graph.listNodes()) await setup.waitForDirectoryDiscovery(id);
    let releaseRoot, releaseChildren, releaseSibling;
    const rootGate = new Promise((resolve) => { releaseRoot = resolve; });
    const childGate = new Promise((resolve) => { releaseChildren = resolve; });
    const siblingGate = new Promise((resolve) => { releaseSibling = resolve; });
    const listings = [];
    const service = new CalculateService(repository, {
      automaticScheduling: true,
      clipAnalyzer: async (paths) => paths.map(() => ({
        type: 'image', embedding: { model: 'test-clip', vector: [1, 0] }, tags: { items: [{ name: '旅行', score: 0.9 }] },
      })),
      registry: { create(definition, dependencies) {
        const node = setup.registry.create(definition, dependencies);
        const list = node.list.bind(node);
        node.list = async (path, ...options) => {
          listings.push([definition.config.root, path]);
          if (definition.config.root === sources[1]) await rootGate;
          if (path) await childGate;
          if (path === children.at(-1)) await siblingGate;
          return list(path, ...options);
        };
        return node;
      } },
    });
    const until = async (predicate) => {
      for (let n = 0; n < 240; n++) {
        if (predicate()) return;
        await delay(25);
      }
      assert.fail('后台任务未在测试时限内达到预期状态');
    };
    const fingerprints = () => repository.listBackgroundTasks().filter(({ type }) => type === 'fingerprint');
    try {
      service.startAutomaticInventory();
      await until(() => listings.filter(([, path]) => path).length === 2);
      const tasks = repository.listBackgroundTasks(true);
      assert.equal(tasks.length, 3);
      assert.ok(tasks.every(({ type }) => type === 'inventory'));
      assert.equal(new Set(tasks.map(({ nodeId }) => nodeId)).size, 3);
      assert.equal(fingerprints().length, 0);
      releaseChildren();
      await until(() => fingerprints().filter(({ state }) => state === 'completed').length === children.length - 1
        && repository.listBackgroundTasks().some(({ type, mediaType, state }) =>
          type === 'media_analysis' && mediaType === 'image' && state === 'completed'));
      assert.equal(repository.listBackgroundTasks(true).filter(({ type }) => type === 'inventory').length, 2);
      assert.equal(listings.filter(([, path]) => path).length, children.length);
      releaseSibling();
      releaseRoot();
      await until(() => fingerprints().filter(({ state }) => state === 'completed').length === children.length);
      assert.deepEqual(listings.filter(([, path]) => path).map(([, path]) => path).sort(), children);
      assert.equal(listings.length, 2 + children.length, 'each directory is listed once');
    } finally {
      const scans = [...service.directoryRuns.values()].map(({ done }) => done);
      service.stopDirectoryDiscoveries();
      releaseRoot();
      releaseChildren();
      releaseSibling();
      await Promise.allSettled(scans);
      service.closeNodeIndexes();
    }
  });
});

test('automatic cloud inventory stays serial and shares the three listing slots with local folders', async () => {
  await withService(async ({ root, repository, service: setup }) => {
    const paths = ['/cloud-a', '/cloud-b', '/cloud-c'];
    repository.createBaiduConnection({
      id: 'auth', name: 'Cloud', config: { token: { access_token: 'test', authorized_paths: paths } },
    });
    let releaseLocal, releaseCloud;
    const localGate = new Promise((resolve) => { releaseLocal = resolve; });
    const cloudGate = new Promise((resolve) => { releaseCloud = resolve; });
    const active = () => repository.listBackgroundTasks(true);
    const requests = [];
    const service = new CalculateService(repository, {
      automaticScheduling: true,
      clipAnalyzer: null,
      nodeIndexCacheRoot: join(root, 'cloud-cache'),
      registry: { create(definition, dependencies) {
        const node = setup.registry.create(definition, dependencies);
        if (definition.type === 'folder') {
          const list = node.list.bind(node);
          node.list = async (...args) => { await localGate; return list(...args); };
        }
        return node;
      } },
      baiduProviderFactory: ({ rootPath }) => ({
        status: async () => ({ state: 'authorized', root: rootPath }),
        list: async (path) => {
          requests.push(path);
          assert.equal(active().filter(({ type }) => type === 'inventory').length, 2);
          assert.equal(active().filter(({ type }) => type === 'cloud_inventory').length, 1);
          if (path === paths[0]) await cloudGate;
          if (path === paths[1]) throw new Error('目录暂不可读');
          return { dir: path, root: rootPath, hasMore: false, list: path === paths[0]
            ? [{ path: `${path}/child`, server_filename: 'child', isdir: 1 }] : [] };
        },
        stat: async () => { throw Object.assign(new Error('不存在'), { code: 'BAIDU_NOT_FOUND' }); },
      }),
    });
    const until = async (predicate) => {
      for (let i = 0; i < 160; i++) {
        if (predicate()) return;
        await delay(15);
      }
      assert.fail('cloud queue did not reach the expected state');
    };
    try {
      for (const id of ['local-a', 'local-b']) {
        const folder = await realpath(await mkdir(join(root, id), { recursive: true }));
        service.mutateGraph((graph) => graph.addNode({ id, type: 'folder', name: id }));
        service.setNodeConfig(id, { root: folder });
      }
      service.startAutomaticInventory();
      await until(() => active().length === 2);
      for (const path of paths) {
        const id = path.slice(1);
        service.mutateGraph((graph) => graph.addNode({ id, type: 'baidu', name: id }));
        service.setNodeConfig(id, { connectionId: 'auth', rootPath: path });
        service.refreshDirectoryDiscovery(id);
      }
      await until(() => requests.length === 1);
      assert.deepEqual(requests, [paths[0]]);
      assert.equal(active().length, 3);
      releaseCloud();
      await until(() => repository.listBackgroundTasks().filter(({ type, state }) => type === 'cloud_inventory'
        && ['failed', 'completed'].includes(state)).length === 4);
      assert.deepEqual(requests, [...paths, `${paths[0]}/child`]);
      assert.equal(service.directoryTopologies()['cloud-a'].entries[0].indexStats.files, 0);
      assert.equal(service.directoryTopologies()['cloud-b'].state, 'error');
      assert.equal(service.directoryTopologies()['cloud-c'].state, 'ready');
      assert.equal(active().length, 2);
    } finally {
      const scans = [...service.directoryRuns.values()].map(({ done }) => done);
      releaseCloud();
      releaseLocal();
      await Promise.allSettled(scans);
      service.stopDirectoryDiscoveries();
      service.closeNodeIndexes();
    }
  });
});

test('a cloud database restore stays within its automatic inventory task', async () => {
  await withService(async ({ root, repository }) => {
    let release;
    let restoring = false;
    const gate = new Promise((resolve) => { release = resolve; });
    repository.createBaiduConnection({
      id: 'test-auth', name: 'Test', config: { token: { access_token: 'test', authorized_paths: ['/cloud'] } },
    });
    const service = new CalculateService(repository, {
      automaticScheduling: true,
      nodeIndexCacheRoot: join(root, 'cloud-cache'),
      baiduProviderFactory: ({ rootPath }) => ({
        status: async () => ({ state: 'authorized', root: rootPath }),
        list: async (path) => ({ dir: path, root: rootPath, list: [], hasMore: false }),
        stat: async () => {
          restoring = true;
          await gate;
          throw Object.assign(new Error('不存在'), { code: 'BAIDU_NOT_FOUND' });
        },
      }),
    });
    try {
      const { node } = await service.createManagedNode({ type: 'baidu' }, { connectionId: 'test-auth', rootPath: '/cloud' });
      service.startAutomaticInventory();
      for (let n = 0; n < 200 && !restoring; n++) await delay(25);
      assert.ok(restoring);
      assert.deepEqual(repository.listBackgroundTasks(true).map(({ type }) => type), ['cloud_inventory']);
      release();
      await service.waitForDirectoryDiscovery(node.id);
      assert.equal(service.directoryTopologies()[node.id].state, 'ready');
    } finally {
      release();
      const running = [...service.directoryRuns.values()].map(({ done }) => done);
      await Promise.allSettled(running);
      service.stopDirectoryDiscoveries();
      service.closeNodeIndexes();
    }
  });
});

test('a failed MD5 blocks automatic media without discarding successfully saved fingerprints', async () => {
  await withService(async ({ root, repository, service: setup }) => {
    const source = join(root, 'unreadable');
    await mkdir(source);
    await writeFile(join(source, 'ok.jpg'), 'image');
    await writeFile(join(source, 'unreadable.txt'), 'unreadable');
    const { node } = await setup.createManagedNode({ type: 'folder' }, { root: source });
    await setup.waitForDirectoryDiscovery(node.id);
    let calls = 0;
    const service = new CalculateService(repository, {
      automaticScheduling: true,
      registry: { create(...args) {
        const storage = setup.registry.create(...args);
        const fingerprint = storage.fingerprint.bind(storage);
        storage.fingerprint = (path) => {
          calls++;
          if (path === 'unreadable.txt') throw new Error('文件暂时不可读');
          return fingerprint(path);
        };
        return storage;
      } },
      clipAnalyzer: () => assert.fail('MD5 未完成时不应启动媒体分析'),
    });
    try {
      service.startAutomaticInventory();
      for (let n = 0; n < 160 && !repository.listBackgroundTasks().some(({ type, state }) =>
        type === 'fingerprint' && state === 'partial'); n++) await delay(25);
      await nextTurn();
      const tasks = repository.listBackgroundTasks();
      assert.ok(tasks.some(({ type, state, error }) => type === 'fingerprint' && state === 'partial' && /文件暂时不可读/.test(error)));
      assert.ok(tasks.every(({ type }) => type !== 'media_analysis'));
      assert.equal(service.getNodeDatabase(node.id).indexStats.fingerprintedFiles, 1);
      assert.equal(calls, 2, '失败任务不会立即进入循环重试');
    } finally {
      service.stopDirectoryDiscoveries();
      service.closeNodeIndexes();
    }
  });
});

test('Baidu inventory uploads only ready directories and restores the completed media snapshot', async () => {
  await withService(async ({ repository, root }) => {
    const saved = new Map();
    const listings = [];
    const uploads = [];
    const directory = '/photos/album';
    const snapshot = `${directory}/.cubby/node.sqlite`;
    let hasMd5 = false;
    let service, nodeId;
    const progress = [];
    const file = (path, isdir, fs_id) => ({ path, server_filename: posix.basename(path), isdir, fs_id, md5: 'provider-md5', size: 10 });
    const missing = () => Object.assign(new Error('不存在'), { code: 'BAIDU_NOT_FOUND' });
    const factory = ({ rootPath }) => ({
      status: async () => ({ state: 'authorized', root: rootPath }),
      list: async (path) => {
        listings.push(path);
        if (path === directory) progress.push(service.directoryTopologies()[nodeId].inventoryProgress);
        return {
          dir: path, root: rootPath, hasMore: false,
          list: path === '/photos' ? [file(directory, 1)] : [
            file(`${directory}/photo.jpg`, 0, 1),
            { ...file(`${directory}/large.mp4`, 0, 9), size: 300 * 1024 ** 2 + 1 },
            { ...file(`${directory}/notes.txt`, 0, 10), md5: hasMd5 ? 'provider-md5' : null },
          ],
        };
      },
      stat: async (path) => {
        if (!saved.has(path)) throw missing();
        const data = saved.get(path);
        return Buffer.isBuffer(data) ? {
          ...file(path, 0, 2),
          size: data.length, md5: createHash('md5').update(data).digest('hex'),
        } : file(path, 1);
      },
      mkdir: async (parent, name) => {
        assert.equal(parent, directory);
        saved.set(`${parent}/${name}`, true);
      },
      upload: async (local, { remoteDir, fileName }) => {
        const path = `${remoteDir}/${fileName}`;
        assert.equal(service.directoryTopologies()[nodeId].inventoryProgress.phase, 'done',
          'a ready directory must not delay inventory of later directories');
        uploads.push(path);
        saved.set(path, await readFile(local));
        return { remotePath: `${remoteDir}/${fileName}` };
      },
      download: async (id, destination) => {
        assert.equal(id, 2, 'only restore the directory database');
        await writeFile(destination, saved.get(snapshot));
        return { path: destination };
      },
    });
    repository.createBaiduConnection({
      id: 'album-auth', name: 'Cloud', config: { token: { access_token: 'test', authorized_paths: ['/photos'] } },
    });
    service = new CalculateService(repository, { baiduProviderFactory: factory, automaticInventory: true });
    try {
      const { node } = await service.createManagedNode({ type: 'baidu' }, { connectionId: 'album-auth', rootPath: '/photos' });
      nodeId = node.id;
      await service.waitForDirectoryDiscovery(node.id);
      const tree = service.directoryTopologies()[node.id];
      assert.deepEqual(progress, [
        { phase: 'listing', path: 'album', discovered: 2, completed: 1, listedFiles: 0 },
      ]);
      assert.deepEqual(tree.inventoryProgress, {
        phase: 'done', path: 'album', discovered: 2, completed: 2, listedFiles: 3,
      });
      assert.deepEqual(tree.inventoryErrors, {});
      const [album] = tree.entries;
      const photo = service.getNodeDatabase(album.id).files.find(({ name }) => name === 'photo.jpg');
      assert.equal(photo.md5, 'provider-md5');
      assert.equal(tree.rootIndexStats.files, 0);
      assert.equal(album.indexStats.mediaBytes, 300 * 1024 ** 2 + 11);
      assert.equal(album.indexStats.analysisEligibleFiles, 1);
      assert.deepEqual(listings, ['/photos', directory]);
      assert.deepEqual(uploads, []);
      const scopedCatalog = await service.browseCatalog({ nodeId, offset: 0, limit: 10 });
      assert.equal(scopedCatalog.total, 3);
      assert.ok(scopedCatalog.files.every(({ nodeId: owner }) => owner === album.id));
      const scopedSearch = await service.searchCatalog({ nodeId, query: 'notes.txt', mediaType: 'other' });
      assert.deepEqual(scopedSearch.files.map(({ name, sourceType }) => [name, sourceType]), [['notes.txt', 'baidu']]);
      assert.deepEqual(listings, ['/photos', directory], 'catalog uses saved directory inventories');
      assert.equal((await service.publishNodeIndex(nodeId)).cloudSync, null);
      await service.saveAndPersistMediaAnalysis({
        fileId: photo.id,
        analysis: { type: 'image', embedding: { model: 'test-clip', vector: [1, 0] }, tags: { items: [] } },
      });
      const blocked = await service.publishNodeIndex(album.id);
      assert.equal(blocked.cloudSyncReadiness, 'md5');
      assert.equal(blocked.indexStats.analyzedFiles, 1);
      assert.deepEqual(uploads, []);
      hasMd5 = true;
      await service.startDirectoryDiscovery(node.id);
      assert.deepEqual(uploads, [snapshot]);
      await service.startDirectoryDiscovery(node.id);
      assert.deepEqual(uploads, [snapshot]);
      const restored = new CalculateService(repository, { baiduProviderFactory: factory, nodeIndexCacheRoot: join(root, 'fresh-cache') });
      try {
        const database = await restored.loadNodeDatabase(album.id);
        assert.equal(database.files.find(({ name }) => name === 'photo.jpg').index.clipVectors, 1);
      } finally {
        restored.closeNodeIndexes();
      }
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('Baidu child reopens a former standalone node cache and keeps its saved analysis when saving inventory', async () => {
  await withService(async ({ root, repository }) => {
    const connectionId = 'album-auth';
    const directory = '/photos/album';
    const photo = `${directory}/photo.jpg`;
    const hash = (owner, path) => createHash('sha256').update(`${owner}\0${path}`).digest('hex');
    const oldId = `baidu-${hash(connectionId, directory)}`;
    const directoryId = `directory-${hash(connectionId, directory)}`;
    const cacheRoot = join(root, 'index-cache');
    const cache = join(cacheRoot, `${oldId}.sqlite`);
    let includeNewFile = false;
    const service = new CalculateService(repository, {
      nodeIndexCacheRoot: cacheRoot,
      clipAnalyzer: () => assert.fail('saved analysis must be reused'),
      baiduProviderFactory: ({ rootPath }) => ({
        status: async () => ({ state: 'authorized', root: rootPath }),
        list: async (path) => ({
          dir: path, root: rootPath, hasMore: false,
          list: [
            { path: photo, server_filename: 'photo.jpg', isdir: 0, size: 10, md5: 'provider-md5' },
            ...(includeNewFile ? [{ path: `${directory}/notes.txt`, server_filename: 'notes.txt', isdir: 0 }] : []),
          ],
        }),
        stat: async () => assert.fail('pending local cache must not be replaced by a cloud snapshot'),
        upload: async () => assert.fail('saving inventory must not upload'),
      }),
    });
    repository.createBaiduConnection({
      id: connectionId, name: 'Photos', config: { token: { access_token: 'test', authorized_paths: ['/photos'] } },
    });
    service.mutateGraph((graph) => graph.addNode({ id: 'cloud', type: 'baidu', name: 'Photos' }));
    service.setNodeConfig('cloud', { connectionId, rootPath: '/photos' });
    const seed = async (owner, storedRoot, path) => {
      const index = await CalculateRepository.open(cache);
      try {
        index.initializeNodeIndex({ id: owner, type: 'baidu', name: 'Album', role: 'both', enabled: true, metadata: {} },
          [], { baiduRootPath: storedRoot });
        const id = hash(owner, path);
        index.upsertFiles(owner, [{
          id, path, name: 'photo.jpg', kind: 'file', size: 10, md5: 'provider-md5', mediaType: 'image',
        }], 'old-scan', { catalogScope: 'direct' });
        index.upsertMedia({ fileId: id, type: 'image', modelId: 'test-clip', frames: [{ vector: [1, 0] }],
          tags: [{ name: '照片标签', score: 0.9 }] });
      } finally {
        index.close();
      }
    };
    const browse = (saveInventory) => service.listNodeContentPage('cloud', directory, {
      start: 0, limit: 20, saveInventory,
    });
    try {
      assert.equal((await browse(false)).inventoryNodeId, directoryId);
      for (const [owner, storedRoot, path] of [
        ['unrelated-node', directory, photo],
        [oldId, '/elsewhere', photo],
        [oldId, directory, '/photos/album-other/photo.jpg'],
      ]) {
        await seed(owner, storedRoot, path);
        await assert.rejects(service.loadNodeDatabase(directoryId), { code: 'NODE_DATABASE_IDENTITY_MISMATCH' });
        assert.equal(CalculateRepository.readStoredNodeId(cache), owner);
        await rm(cache);
      }
      await seed(oldId, directory, photo);
      repository.setStateMeta(`cloud-index:${cache}`, 'error');
      const restored = await service.loadNodeDatabase(directoryId);
      assert.equal(restored.scanId, 'old-scan');
      assert.equal(restored.files[0].id, hash(directoryId, photo));
      assert.equal(restored.files[0].md5, 'provider-md5');
      assert.equal(restored.files[0].index.clipVectors, 1);
      assert.ok(restored.files[0].index.tags.some(({ name }) => name === '照片标签'));
      assert.equal(CalculateRepository.readStoredNodeId(cache), directoryId);
      assert.deepEqual(service.nodeIndexes.get(directoryId).repository.getFormerNodeIds(directoryId), []);
      includeNewFile = true;
      const { inventoryTaskId } = await browse(true);
      let task;
      for (let i = 0; i < 100; i++) {
        task = service.listBackgroundTasks().tasks.find(({ id }) => id === inventoryTaskId);
        if (['completed', 'failed'].includes(task?.state)) break;
        await delay(10);
      }
      assert.equal(task?.state, 'completed', task?.error);
      const saved = await service.getNodeContentIndex(directoryId, [photo]);
      assert.notEqual(saved.scanId, restored.scanId);
      assert.equal(saved.summary.files, 2);
      assert.deepEqual(saved.files[0].index, restored.files[0].index);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('Baidu directory discovery follows all root pages and retains a known branch on a partial refresh', async () => {
  await withService(async ({ repository }) => {
    const directory = (name, parent = '/photos') => ({
      server_filename: name, path: `${parent}/${name}`, isdir: 1,
    });
    let fail = false;
    const calls = [];
    const service = new CalculateService(repository, {
      baiduProviderFactory: () => ({
        status: async () => ({ state: 'authorized', root: '/photos' }),
        list: async (path, { start = 0 } = {}) => {
          calls.push([path, start]);
          if (fail && path === '/photos/Travel') throw new Error('目录暂时不可访问');
          const list = path !== '/photos'
            ? path === '/photos/Travel' ? [directory('Japan', path), directory('.cubby', path)] : []
            : start === 0 ? [directory('Family')] : [directory('Travel')];
          return { dir: path, root: '/photos', list, hasMore: path === '/photos' && start === 0 };
        },
      }),
    });
    repository.createBaiduConnection({
      id: 'baidu-test',
      name: 'Test',
      config: { token: { access_token: 'test', authorized_paths: ['/photos'] } },
    });
    const { node } = await service.createManagedNode({ type: 'baidu' }, { connectionId: 'baidu-test', rootPath: '/photos' });
    await service.waitForDirectoryDiscovery(node.id);
    assert.deepEqual(calls, [
      ['/photos', 0], ['/photos', 1], ['/photos/Family', 0],
      ['/photos/Travel', 0], ['/photos/Travel/Japan', 0],
    ]);
    const ready = service.directoryTopologies()[node.id];
    assert.equal(ready.state, 'ready');
    assert.deepEqual(ready.entries.map(({ path }) => path), ['Family', 'Travel', 'Travel/Japan']);
    fail = true;
    await service.startDirectoryDiscovery(node.id);
    const partial = service.directoryTopologies()[node.id];
    assert.equal(partial.state, 'partial');
    assert.deepEqual(partial.entries, ready.entries);
    assert.match(partial.error, /目录暂时不可访问/);
    const tasks = service.listBackgroundTasks().tasks.filter(({ type }) => type === 'cloud_inventory');
    assert.ok(tasks.some(({ state, progress }) => state === 'completed' && progress.done === 4 && progress.total === 4));
    assert.ok(tasks.some(({ state, error }) => state === 'partial' && /目录暂时不可访问/.test(error)));
  });
});

test('refreshing an unchanged Baidu directory clears its inventory error without replacing the saved scan', async () => {
  await withService(async ({ repository }) => {
    const folder = '/photos/album';
    const photo = `${folder}/photo.jpg`;
    let offline = false;
    const service = new CalculateService(repository, {
      automaticInventory: true,
      baiduProviderFactory: ({ rootPath }) => ({
        status: async () => ({ state: 'authorized', root: rootPath }),
        list: async (dir) => {
          if (offline && dir === folder) throw new Error('网络不可用，任务保留');
          return { dir, root: rootPath, hasMore: false, list: dir === '/photos'
            ? [{ path: folder, server_filename: 'album', isdir: 1 }]
            : [{ path: photo, server_filename: 'photo.jpg', isdir: 0, size: 10, md5: 'saved-md5', fs_id: 123 }] };
        },
        stat: async () => { throw Object.assign(new Error('不存在'), { code: 'BAIDU_NOT_FOUND' }); },
      }),
    });
    try {
      repository.createBaiduConnection({
        id: 'auth', name: 'Cloud', config: { token: { access_token: 'test', authorized_paths: ['/photos'] } },
      });
      service.mutateGraph((graph) => graph.addNode({ id: 'cloud', type: 'baidu', name: 'Cloud' }));
      service.setNodeConfig('cloud', { connectionId: 'auth', rootPath: '/photos' });
      await service.startDirectoryDiscovery('cloud');
      const child = service.directoryTopologies().cloud.entries.find(({ path }) => path === 'album');
      const saved = await service.getNodeContentIndex(child.id, [photo]);
      assert.equal(saved.summary.fingerprintedFiles, 1);

      offline = true;
      await service.startDirectoryDiscovery('cloud');
      assert.match(service.directoryTopologies().cloud.inventoryErrors.album, /网络不可用/);
      const browse = () => service.listNodeContentPage(child.id, null, { start: 0, limit: 10, saveInventory: true });
      const cached = await browse();
      assert.equal(cached.cached, true);
      assert.equal(cached.entries.length, 1);
      assert.match(service.directoryTopologies().cloud.inventoryErrors.album, /网络不可用/);

      offline = false;
      const { inventoryTaskId } = await browse();
      let task;
      for (let i = 0; i < 100; i++) {
        task = service.listBackgroundTasks().tasks.find(({ id }) => id === inventoryTaskId);
        if (['completed', 'failed'].includes(task?.state)) break;
        await delay(10);
      }
      assert.equal(task?.state, 'completed', task?.error);
      assert.equal((await service.getNodeContentIndex(child.id, [photo])).scanId, saved.scanId);
      const tree = service.directoryTopologies().cloud;
      assert.deepEqual(tree.inventoryErrors, {});
      assert.equal(tree.error, null);
      assert.equal(tree.state, 'ready');
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('baidu connection owns tokens and nodes select authorized_paths explicitly', async () => {
  await withService(async ({ repository }) => {
    const calls = [];
    const factory = ({ store, rootPath }) => ({
      configure: async (config) => store.save({ ...config, token: null }),
      beginAuth: async () => {
        const config = await store.load();
        await store.save({
          ...config,
          pendingAuth: { state: 'state-1', startedAt: Date.now() },
        });
        return { url: 'https://example.test/oauth', mode: 'callback', state: 'state-1' };
      },
      completeAuth: async (code, state) => {
        if (code === 'rejected-code') {
          throw Object.assign(new Error('provider private payload'), { details: { errno: 20030 } });
        }
        calls.push(['auth', code, state]);
        const config = await store.load();
        await store.save({
          ...config,
          pendingAuth: null,
          token: {
            access_token: 'token',
            refresh_token: 'refresh',
            authorized_paths: ['/照片', '/视频'],
          },
        });
      },
      status: async () => {
        const config = await store.load();
        return {
          state: config.token ? 'authorized' : 'configured',
          root: rootPath || '',
          authorizedPaths: config.token?.authorized_paths || [],
        };
      },
      list: async (path) => {
        calls.push(['list', path]);
        return { dir: path, root: path, list: [], hasMore: false };
      },
    });
    const service = new CalculateService(repository, {
      baiduProviderFactory: factory,
      baiduOAuthConfig: {
        appKey: 'server-key',
        appName: '默认相册应用',
        secretKey: 'server-secret',
        redirectUri: 'https://state.example.test/api/baidu/oauth/callback',
      },
    });
    assert.deepEqual(service.baiduAuthorizationStatus(), {
      configured: true,
      callbackOrigin: 'https://state.example.test',
      defaultAppName: '默认相册应用',
      error: null,
      tunnel: { running: false, url: null },
    });
    await assert.rejects(
      service.beginBaiduAuthorization({ name: '不完整的凭据', appKey: 'user-app-key' }),
      /请同时填写 AppKey 和 SecretKey/,
    );
    assert.deepEqual(service.listBaiduConnections(), []);
    const started = await service.beginBaiduAuthorization({
      name: '我的百度网盘',
      appName: ' 自有相册应用 ',
      appKey: ' user-app-key ',
      secretKey: ' user-secret-key ',
    });
    assert.equal(started.authorization.url, 'https://example.test/oauth');
    assert.equal(started.connection.state, 'authorizing');
    assert.equal(started.connection.appName, '自有相册应用');
    assert.equal(service.setBaiduConnectionAppName(started.connection.id, '修正后的应用名').appName, '修正后的应用名');
    assert.equal(repository.getBaiduConnectionConfig(started.connection.id).config.appKey, 'user-app-key');
    assert.equal(repository.getBaiduConnectionConfig(started.connection.id).config.secretKey, 'user-secret-key');
    assert.equal(JSON.stringify(started).includes('user-secret-key'), false);
    await assert.rejects(
      service.completeBaiduAuthorization({ code: 'rejected-code', state: 'state-1' }),
      /回调地址.*20030/,
    );
    const rejected = service.getBaiduConnection(started.connection.id);
    assert.equal(rejected.state, 'error');
    assert.equal(rejected.requiresNewAuthorization, false);
    assert.match(rejected.authError, /回调地址.*20030/);
    assert.equal(JSON.stringify(rejected).includes('provider private payload'), false);
    await service.restartBaiduAuthorization(started.connection.id);
    assert.equal(repository.getBaiduConnectionConfig(started.connection.id).config.secretKey, 'user-secret-key');
    const connection = await service.completeBaiduAuthorization({
      code: 'code',
      state: 'state-1',
    });
    assert.deepEqual(connection.authorizedPaths, ['/照片', '/视频']);
    assert.equal(connection.appName, '修正后的应用名');
    assert.equal(JSON.stringify(service.listBaiduConnections()).includes('user-secret-key'), false);
    assert.equal(JSON.stringify(service.listBaiduConnections()).includes('"access_token"'), false);
    const result = await service.createManagedNode(
      { type: 'baidu' },
      { connectionId: connection.id, rootPath: '/照片' },
    );
    assert.equal(result.status.state, 'ready');
    assert.equal(result.node.name, '照片');
    assert.equal(result.node.role, 'both');
    assert.match(result.node.id, /^baidu-[a-f0-9]{64}$/);
    assert.deepEqual(calls, [
      ['auth', 'code', 'state-1'],
      ['list', '/照片'],
    ]);
    assert.deepEqual(service.getNodeConfig(result.node.id), {
      connectionId: connection.id,
      rootPath: '/照片',
    });
    assert.equal(
      repository.getBaiduConnectionConfig(connection.id).config.token.access_token,
      'token',
    );
    service.updateNode(result.node.id, { id: 'cloud-photos', name: '网盘相册' });
    const repeated = await service.createManagedNode(
      { type: 'baidu', role: 'sink' },
      { connectionId: connection.id, rootPath: '/照片' },
    );
    assert.equal(repeated.node.id, 'cloud-photos');
    assert.equal(repeated.node.name, '网盘相册');
    assert.deepEqual(service.listBaiduConnections()[0].nodes, [
      { id: 'cloud-photos', name: '网盘相册', path: '/照片' },
    ]);
    assert.throws(() => service.deleteBaiduConnection(connection.id), { code: 'GRAPH_NODE_IN_USE' });
    const unused = await service.beginBaiduAuthorization({});
    assert.equal(unused.connection.appName, '默认相册应用');
    service.deleteBaiduConnection(unused.connection.id);
    assert.deepEqual(service.listBaiduConnections().map(({ id }) => id), [connection.id]);
  });
});

test('manual Baidu credentials can start OAuth with only a server callback configured', async () => {
  await withService(async ({ repository }) => {
    const redirectUri = 'https://state.example.test/api/baidu/oauth/callback';
    const service = new CalculateService(repository, { baiduOAuthConfig: { redirectUri } });
    assert.deepEqual(service.baiduAuthorizationStatus(), {
      configured: false,
      callbackOrigin: 'https://state.example.test',
      defaultAppName: null,
      error: null,
      tunnel: { running: false, url: null },
    });
    await assert.rejects(service.beginBaiduAuthorization({}), /请填写 AppKey 和 SecretKey/);
    const result = await service.beginBaiduAuthorization({ appKey: 'user-app-key', secretKey: 'user-secret-key' });
    const authorization = new URL(result.authorization.url);
    assert.equal(authorization.searchParams.get('client_id'), 'user-app-key');
    assert.equal(authorization.searchParams.get('redirect_uri'), redirectUri);
    assert.equal(JSON.stringify(result).includes('user-secret-key'), false);
    const restarted = await service.restartBaiduAuthorization(result.connection.id);
    assert.equal(new URL(restarted.authorization.url).searchParams.get('client_id'), 'user-app-key');
  });
});

test('baidu node uploads and reloads its database from the authorized root', async () => {
  await withService(async ({ root, repository }) => {
    const remote = {
      directory: false,
      database: null,
      uploadedPath: null,
      rejectUpload: true,
      uploadAttempts: 0,
      pages: [],
      downloads: [],
    };
    const remoteRoot = '/照片';
    const photo = Buffer.from('cloud photo');
    const entry = (path, isDirectory, size = 0, fsId = null) => ({
      fs_id: fsId,
      server_filename: posix.basename(path),
      path,
      isdir: isDirectory ? 1 : 0,
      size,
      md5: isDirectory ? null : createHash('md5').update(
        path.endsWith('node.sqlite') ? remote.database
          : remote.changedPhoto && path === `${remoteRoot}/photo.jpg` ? 'changed photo' : photo,
      ).digest('hex'),
      server_mtime: 1_700_000_000,
      thumbs: /\.jpg$/.test(path) ? { url3: `https://thumbnail0.baidupcs.com/${fsId}?rev=${remote.freshPreviews ? 1 : 0}` } : undefined,
    });
    const providerFactory = () => ({
      status: async () => ({
        state: 'authorized',
        root: remoteRoot,
        authorizedPaths: [remoteRoot],
      }),
      list: async (path, { start = 0, limit = 200 } = {}) => {
        const list = [];
        if (path === remoteRoot) {
          remote.pages.push(start);
          list.push(entry(`${remoteRoot}/photo.jpg`, false, photo.length, 1));
          for (let i = 0; i < 198; i++) list.push(entry(`${remoteRoot}/note-${i}.txt`, false, photo.length + Number(i === 0 && remote.changedNote === true), i + 3));
          list.push(entry(`${remoteRoot}/clip.mp4`, false, photo.length, 301));
          list.push(entry(`${remoteRoot}/later.jpg`, false, photo.length, 202));
          list.push(entry(`${remoteRoot}/子目录`, true));
          if (remote.directory) list.unshift(entry(`${remoteRoot}/.cubby`, true));
        } else if (path === `${remoteRoot}/子目录`) {
          list.push(entry(`${path}/nested.jpg`, false, photo.length, 302));
          list.push(entry(`${path}/nested.mp4`, false, photo.length, 303));
        } else if (path === `${remoteRoot}/.cubby` && remote.database) {
          list.push(entry(
            `${remoteRoot}/.cubby/node.sqlite`,
            false,
            remote.database.length,
            2,
          ));
        }
        return { dir: path, root: remoteRoot, list: list.slice(start, start + limit), hasMore: false };
      },
      stat: async (path) => {
        if (remote.allowPreviewFallback && path === `${remoteRoot}/photo.jpg`) {
          return entry(path, false, photo.length, 1);
        }
        if (!path.includes('/.cubby')) {
          assert.fail(`file scan or analysis should reuse listing metadata: ${path}`);
        }
        if (path === `${remoteRoot}/.cubby` && remote.directory) {
          return entry(path, true);
        }
        if (path === `${remoteRoot}/.cubby/node.sqlite` && remote.database) {
          return entry(path, false, remote.database.length, 2);
        }
        const error = new Error(`文件或目录不存在：${path}`);
        error.code = 'BAIDU_NOT_FOUND';
        throw error;
      },
      mkdir: async (parent, name) => {
        assert.equal(parent, remoteRoot);
        assert.equal(name, '.cubby');
        remote.directory = true;
        return { path: `${parent}/${name}` };
      },
      upload: async (localFile, { remoteDir, fileName, onProgress }) => {
        remote.uploadAttempts++;
        if (remote.rejectUpload) {
          const error = new Error('upload rejected');
          error.code = 'BAIDU_FORBIDDEN';
          error.details = { errno: -7, httpStatus: 403, data: { access_token: 'do-not-return' } };
          throw error;
        }
        remote.database = await readFile(localFile);
        remote.uploadedPath = `${remoteDir}/${fileName}`;
        if (remote.mismatchedMd5) {
          if (remote.corruptDatabase) remote.database[0] ^= 1;
          onProgress({ phase: 'verifying' });
          const error = new Error('metadata MD5 does not match');
          error.code = 'BAIDU_VERIFY_FAILED';
          error.details = { checks: { size: true, md5: false } };
          throw error;
        }
        return { remotePath: remote.uploadedPath, size: remote.database.length };
      },
      openMedia: async () => ({ response: new Response(photo), size: photo.length }),
      download: async (fsId, destination) => {
        remote.downloads.push(fsId);
        const content = fsId === 2 ? remote.database : photo;
        await writeFile(destination, content);
        return { path: destination, size: content.length };
      },
    });

    repository.createBaiduConnection({
      id: 'cloud-connection',
      name: 'Cloud',
      config: {
        token: {
          access_token: 'token',
          scope: 'basic,netdisk',
          authorized_paths: [remoteRoot],
        },
      },
    });
    const service = new CalculateService(repository, {
      baiduProviderFactory: providerFactory,
      clipAnalyzer: null,
      nodeIndexCacheRoot: join(root, 'cloud-cache'),
    });
    service.mutateGraph((graph) => graph.addNode({
      id: 'cloud',
      type: 'baidu',
      name: 'Cloud',
    }));
    service.setNodeConfig('cloud', {
      connectionId: 'cloud-connection',
      rootPath: remoteRoot,
    });

    const indexed = await service.updateNodeDatabase('cloud');
    assert.equal(indexed.summary.files, 201);
    assert.equal(indexed.summary.fingerprintedFiles, 201);
    assert.deepEqual(indexed.files.filter((file) => file.analysisEligible).map((file) => file.name).sort(), ['clip.mp4', 'later.jpg', 'photo.jpg']);
    assert.equal(indexed.cloudSync, null);
    assert.equal(indexed.cloudSyncReadiness, null);
    assert.equal(indexed.cloudSyncError, null);
    assert.equal(remote.uploadAttempts, 0);
    assert.deepEqual(remote.pages, [0, 200]);
    assert.deepEqual(remote.downloads, []);
    service.closeNodeIndexes();
    const previews = [];
    const resumed = new CalculateService(repository, {
      baiduProviderFactory: providerFactory,
      nodeIndexCacheRoot: join(root, 'cloud-cache'),
      thumbnailFetch: async (url) => {
        const target = new URL(url);
        previews.push(target.pathname);
        if (target.searchParams.get('rev') === '0') return new Response(null, { status: 403 });
        return new Response('small preview', { headers: { 'Content-Type': 'image/jpeg' } });
      },
      clipAnalyzer: async (paths) => paths.map((path) => {
        const bad = indexed.files.find((file) => file.name === 'later.jpg');
        if (path.includes(bad.id)) throw new Error('unsupported image');
        return {
          type: 'image', embedding: { model: 'test-clip', vector: [1, 0] },
          tags: { items: [{ name: '照片标签', score: 0.9 }] },
        };
      }),
    });
    const cachedCatalog = await resumed.browseCatalog({ mediaType: 'image', offset: 0, limit: 40 });
    assert.equal(cachedCatalog.total, 2);
    assert.equal(cachedCatalog.nodes[0].status, 'indexed');
    assert.deepEqual(remote.downloads, []);
    const cached = await resumed.loadNodeDatabase('cloud');
    assert.equal(cached.summary.files, 201);
    assert.equal((await resumed.publishNodeIndex('cloud')).cloudSyncReadiness, null);
    assert.equal(remote.uploadAttempts, 0);
    remote.freshPreviews = true;
    assert.equal((await resumed.startMediaAnalysis('cloud', { mediaType: 'image' })).total, 2);
    const analysis = await resumed.waitForMediaAnalysis('cloud', 'image');
    assert.equal(analysis.succeeded, 1);
    assert.equal(analysis.failures.length, 1);
    assert.equal(resumed.getNodeDatabase('cloud').cloudSync, 'pending');
    assert.equal(resumed.getNodeDatabase('cloud').cloudSyncError, null);
    resumed.clipAnalyzer = async (paths) => paths.map(() => ({
      type: 'image', embedding: { model: 'test-clip', vector: [1, 0] }, tags: { items: [] },
    }));
    assert.equal((await resumed.startMediaAnalysis('cloud', { mediaType: 'image', retry: true })).total, 1);
    assert.equal((await resumed.waitForMediaAnalysis('cloud', 'image')).succeeded, 1);
    assert.equal(remote.uploadAttempts, 0, 'completed images must wait for the video');
    assert.equal(resumed.listBackgroundTasks().tasks.filter(({ type }) => type === 'publish').length, 0);
    assert.deepEqual(remote.downloads, []);
    assert.deepEqual(new Set(previews), new Set(['/1', '/202']));
    const imageId = indexed.files.find((file) => file.name === 'photo.jpg').id;
    remote.allowPreviewFallback = true;
    const reduced = await resumed.prepareMediaContent(imageId);
    assert.equal(reduced.quality, 'reduced');
    assert.ok(reduced.previewImage);
    const thumbnailRequests = previews.length;
    const selectedOriginal = await resumed.prepareMediaContent(imageId, { original: true });
    assert.equal(selectedOriginal.quality, 'original');
    assert.equal(await selectedOriginal.remote.response.text(), photo.toString());
    assert.equal(previews.length, thumbnailRequests, 'an explicit original request must bypass available thumbnails');
    remote.freshPreviews = false;
    const original = await resumed.prepareMediaContent(imageId);
    assert.equal(original.quality, 'original');
    assert.equal(await original.remote.response.text(), photo.toString());
    remote.freshPreviews = true;
    remote.allowPreviewFallback = false;
    assert.equal(resumed.getMediaAnalysisStatus('cloud', 'video'), null);
    resumed.clipAnalyzer = async () => [{
      type: 'video', embedding: { model: 'test-clip' },
      keyframes: [{ embedding: { vector: [0, 1] } }],
    }];
    assert.equal((await resumed.startMediaAnalysis('cloud', { mediaType: 'video' })).total, 1);
    assert.equal((await resumed.waitForMediaAnalysis('cloud', 'video')).succeeded, 1);
    assert.deepEqual(remote.downloads, [301]);
    assert.equal(remote.uploadAttempts, 1);
    assert.equal(resumed.getNodeDatabase('cloud').cloudSyncReadiness, 'ready');
    assert.deepEqual(resumed.getNodeDatabase('cloud').cloudSyncError, {
      step: '上传节点数据库',
      message: '百度网盘拒绝访问该位置',
      code: 'BAIDU_FORBIDDEN',
      errno: -7,
      httpStatus: 403,
    });
    remote.rejectUpload = false;
    assert.equal((await resumed.updateNodeDatabase('cloud')).cloudSync, 'error');
    assert.equal(remote.uploadAttempts, 1, 'unchanged scan must not retry the failed upload');
    assert.equal((await resumed.publishNodeIndex('cloud')).cloudSync, null);
    assert.equal(remote.uploadAttempts, 2);
    assert.equal(remote.uploadedPath, `${remoteRoot}/.cubby/node.sqlite`);
    assert.deepEqual(repository.listFiles({ nodeId: 'cloud' }), []);
    resumed.closeNodeIndexes();
    resumed.updateNode('cloud', { id: 'cloud-renamed' });

    const reconnected = new CalculateService(repository, {
      baiduProviderFactory: providerFactory,
      clipAnalyzer: null,
      nodeIndexCacheRoot: join(root, 'reconnected-cache'),
    });
    assert.equal(repository.getBaiduConnectionConfig('cloud-connection').config.token.access_token, 'token');
    const freshCatalog = await reconnected.browseCatalog({ offset: 0, limit: 2 });
    assert.equal(freshCatalog.total, 201);
    assert.equal(freshCatalog.files.length, 2);
    assert.equal(freshCatalog.nodes[0].status, 'indexed');
    assert.deepEqual(remote.downloads, [301, 2], 'only fetch the remote SQLite snapshot');
    const loaded = await reconnected.loadNodeDatabase('cloud-renamed');
    assert.equal(loaded.exists, true);
    assert.equal(loaded.summary.files, 201);
    assert.equal(loaded.summary.embeddedFiles, 3);
    assert.equal(loaded.files[0].nodeId, 'cloud-renamed');
    assert.equal(loaded.files[0].id, indexed.files[0].id);
    remote.mismatchedMd5 = true;
    remote.corruptDatabase = true;
    remote.changedNote = true;
    const corrupt = await reconnected.updateNodeDatabase('cloud-renamed');
    assert.equal(corrupt.cloudSync, 'error');
    assert.equal(corrupt.cloudSyncError.code, 'CLOUD_INDEX_CONTENT_MISMATCH');
    assert.equal(corrupt.summary.files, 201);
    remote.corruptDatabase = false;
    const verified = await reconnected.publishNodeIndex('cloud-renamed');
    assert.equal(verified.cloudSync, null);
    assert.equal(verified.cloudSyncError, null);
    assert.deepEqual(remote.downloads, [301, 2, 2, 2], 'verify only the remote SQLite snapshot');
    reconnected.closeNodeIndexes();

    const cleanRepository = await CalculateRepository.open(join(root, 'new-machine', 'calculate.sqlite'));
    const clean = new CalculateService(cleanRepository, { baiduProviderFactory: providerFactory, clipAnalyzer: null });
    try {
      cleanRepository.createBaiduConnection({
        id: 'new-authorization',
        name: 'Cloud',
        config: { token: { access_token: 'new-token', authorized_paths: [remoteRoot] } },
      });
      const { node } = await clean.createManagedNode({ type: 'baidu' }, {
        connectionId: 'new-authorization', rootPath: remoteRoot,
      });
      assert.notEqual(node.id, 'cloud-renamed');
      const { database: validSnapshot } = remote;
      const staged = join(root, 'snapshot-fixture', 'node.sqlite');
      await mkdir(join(root, 'snapshot-fixture'));
      await writeFile(staged, validSnapshot);
      const snapshot = await CalculateRepository.open(staged);
      snapshot.setStateMeta('baidu_root_path', '/不同的目录');
      snapshot.close();
      remote.database = await readFile(staged);
      await assert.rejects(clean.loadNodeDatabase(node.id), { code: 'NODE_DATABASE_IDENTITY_MISMATCH' });

      const legacy = await CalculateRepository.open(staged);
      legacy.setStateMeta('baidu_root_path', '');
      legacy.close();
      remote.database = await readFile(staged);
      const downloadsBeforeRestore = remote.downloads.length;
      const restored = await clean.loadNodeDatabase(node.id);
      const photoByName = (db) => db.files.find((file) => file.name === 'photo.jpg');
      assert.equal(restored.summary.embeddedFiles, 3);
      assert.notEqual(photoByName(restored).id, photoByName(loaded).id);
      assert.equal(photoByName(restored).index.clipVectors, 1);
      assert.ok(photoByName(restored).index.tags.some((tag) => tag.name === '照片标签'));
      assert.deepEqual(remote.downloads.slice(downloadsBeforeRestore), [2]);
      remote.mismatchedMd5 = false;
      const rescanned = await clean.updateNodeDatabase(node.id);
      assert.deepEqual(photoByName(rescanned).index, photoByName(restored).index);
      for (const mediaType of ['image', 'video']) {
        assert.equal((await clean.startMediaAnalysis(node.id, { mediaType })).total, 0);
        assert.equal((await clean.waitForMediaAnalysis(node.id, mediaType)).state, 'completed');
      }
      assert.deepEqual(remote.downloads.slice(downloadsBeforeRestore), [2], 'do not fetch media when the analysis is already saved');
      remote.changedPhoto = true;
      const attemptsBeforeChange = remote.uploadAttempts;
      const changed = await clean.updateNodeDatabase(node.id);
      assert.equal(photoByName(changed).index.clipVectors, 0);
      assert.deepEqual(photoByName(changed).index.tags, []);
      assert.equal(changed.summary.embeddedFiles, 2);
      assert.equal(changed.cloudSyncReadiness, 'media');
      assert.equal(remote.uploadAttempts, attemptsBeforeChange);
      clean.closeNodeIndexes();
      cleanRepository.updateBaiduConnectionConfig('new-authorization', {
        appKey: 'test-app',
        secretKey: 'test-secret',
        redirectUri: 'https://example.com/api/baidu/oauth/callback',
        token: { access_token: 'test-token', authorized_paths: ['/其他目录'] },
      });
      const disconnected = new CalculateService(cleanRepository, { clipAnalyzer: null });
      try {
        const status = await disconnected.nodeStatus(node.id);
        assert.equal(status.state, 'directory_unauthorized');
        assert.equal(status.root, remoteRoot);
        assert.equal(status.indexStats.files, 201);
        const offline = await disconnected.loadNodeDatabase(node.id);
        assert.equal(photoByName(offline).md5, photoByName(changed).md5);
        assert.equal(offline.summary.embeddedFiles, 2);
        await assert.rejects(disconnected.listNodeContent(node.id), { code: 'IO_NODE_IO_FAILED' });
        await assert.rejects(disconnected.startMediaAnalysis(node.id, { mediaType: 'image' }), /授权不包含此目录/);
      } finally {
        disconnected.closeNodeIndexes();
      }
    } finally {
      clean.closeNodeIndexes();
      cleanRepository.close();
    }
  });
});

test('storage cleanup filters inventory and analyzed media, and paginates by size across nodes', async () => {
  await withService(async ({ root, service }) => {
    try {
      for (const [nodeId, entries] of [
        ['a', [['Screenshot 01.png', 120], ['renamed.png', 90, 'image', 1440, 1920, '屏幕截图'],
          ['small.jpg', 40, 'image', 600, 799], ['edge.jpg', 30, 'image', 600, 800]]],
        ['b', [['largest.zip', 180], ['small-video.mp4', 120, 'video', 479, 854],
          ['Screenshot notes.txt', 10], ['unmeasured.jpg', 5]]],
      ]) {
        const folder = join(root, nodeId);
        await mkdir(folder);
        service.mutateGraph((graph) => graph.addNode({ id: nodeId, type: 'folder', name: nodeId }));
        service.setNodeConfig(nodeId, { root: folder });
        for (const [name, size] of entries) await writeFile(join(folder, name), Buffer.alloc(size));
        const files = await service.scanNode(nodeId);
        for (const [name, , type, width, height, tag] of entries) {
          if (!type) continue;
          service.saveMediaAnalysis({
            fileId: files.find((file) => file.name === name).id,
            analysis: {
              type, media: { width, height },
              embedding: { model: 'test-clip', vector: [1, 0] },
              keyframes: [{ vector: [1, 0] }],
              tags: { items: tag ? [{ name: tag, score: 0.9 }] : [] },
            },
          });
        }
      }

      const query = { offset: 0, limit: 10, minBytes: 120 };
      const screenshots = await service.refreshCleanup({ ...query, category: 'screenshots' });
      assert.deepEqual(screenshots.files.map(({ name, reason }) => [name, reason]), [
        ['Screenshot 01.png', 'filename'], ['renamed.png', 'tag'],
      ]);
      const quality = await service.refreshCleanup({ ...query, category: 'quality' });
      assert.deepEqual(quality.files.map(({ name, width, height }) => [name, width, height]), [
        ['small-video.mp4', 479, 854], ['small.jpg', 600, 799],
      ]);
      const first = await service.refreshCleanup({ ...query, category: 'large', limit: 1 });
      const rest = await service.cachedCleanup({ ...query, category: 'large', offset: 1 });
      assert.equal(first.total, 3);
      assert.equal(first.files[0].name, 'largest.zip');
      assert.equal(rest.total, 3);
      assert.deepEqual(new Set(rest.files.map(({ name }) => name)), new Set(['Screenshot 01.png', 'small-video.mp4']));
      const scoped = await service.refreshCleanup({ ...query, category: 'large', nodeId: 'a', minBytes: 121 });
      assert.equal(scoped.total, 0);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('manual cleanup checks keep running without a result request and expose the same task on return', async () => {
  await withService(async ({ root, service }) => {
    const folder = join(root, 'background-cleanup');
    await mkdir(folder);
    await Promise.all(['Screenshot a.png', 'Screenshot b.png'].map((path) => writeFile(join(folder, path), 'same data')));
    service.mutateGraph((graph) => graph.addNode({ id: 'local', type: 'folder', name: '本地' }));
    service.setNodeConfig('local', { root: folder });
    try {
      await service.scanNode('local');
      const scope = (category, nodeId = 'local', minBytes = 1) => ({ category, nodeId, minBytes, limit: 40, offset: 0 });
      const options = ['duplicates', 'screenshots', 'quality', 'large'].map((category) => scope(category));
      for (const option of options) assert.equal(service.cleanupCheckStatus(option), null);
      assert.equal((await service.cachedCleanup(options[1])).checkedAt, null);

      const started = options.map((option) => service.startCleanupCheck(option));
      assert.ok(started.every(({ state }) => state === 'running'));
      assert.equal(service.startCleanupCheck(options[1]).id, started[1].id);
      assert.equal(service.cleanupCheckStatus(scope('large', 'local', 2)), null);
      assert.equal(service.cleanupCheckStatus(scope('screenshots', null)), null);
      assert.equal(service.listBackgroundTasks().tasks.filter(({ id, state }) =>
        state === 'running' && started.some((task) => task.id === id)).length, 4);

      // No callers wait on the checks or read their results while work is in progress.
      for (let attempt = 0; attempt < 120 && service.listBackgroundTasks().tasks.some(({ id, state }) =>
        state === 'running' && started.some((task) => task.id === id)); attempt++) await delay(10);

      const finished = options.map((option) => service.cleanupCheckStatus(option));
      assert.deepEqual(finished.map(({ id, state }) => [id, state]), started.map(({ id }) => [id, 'completed']));
      assert.equal(service.duplicateResultsPage(null, 0, 'local').totalGroups, 1);
      assert.deepEqual((await Promise.all(options.slice(1).map((option) => service.cachedCleanup(option))))
        .map(({ total }) => total), [2, 0, 2]);
      assert.equal(service.listBackgroundTasks().tasks.filter(({ type }) => type === 'cleanup' || type === 'duplicates').length, 4);
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('cleanup snapshots survive reopen, keep empty checks, and update only on refresh or deletion', async () => {
  await withService(async ({ root, database, service }) => {
    const folder = join(root, 'persistent-cleanup');
    const primary = 'Screenshot a.png';
    const query = (category, nodeId = null, minBytes = 1) => ({ category, nodeId, minBytes, offset: 0, limit: 40 });
    await mkdir(folder);
    await writeFile(join(folder, primary), 'sample photo');
    service.mutateGraph((graph) => graph.addNode({ id: 'local', type: 'folder', name: '本地' }));
    service.setNodeConfig('local', { root: folder });
    const [file] = await service.scanNode('local');
    service.saveMediaAnalysis({ fileId: file.id, analysis: {
      type: 'image', media: { width: 200, height: 300 }, embedding: { model: 'test-clip', vector: [1, 0] },
      tags: { items: [] },
    } });
    const options = [query('quality'), query('screenshots'), query('large'), query('screenshots', 'local'), query('large', null, 1024)];
    assert.equal((await service.cachedCleanup(options[0])).checkedAt, null);
    const snapshots = await Promise.all(options.map((option) => service.refreshCleanup(option)));
    assert.deepEqual(snapshots.map(({ total }) => total), [1, 1, 1, 1, 0]);
    assert(snapshots.every(({ checkedAt }) => typeof checkedAt === 'string'));
    assert.equal((await service.cachedCleanup(query('large', null, 2048))).checkedAt, null);

    // A new file in the underlying inventory does not change a saved result.
    await writeFile(join(folder, 'Screenshot new.png'), 'new photo');
    await service.scanNode('local');
    service.closeNodeIndexes();
    const reopened = await CalculateRepository.open(database);
    const restored = new CalculateService(reopened, { clipAnalyzer: null });
    try {
      const pages = await Promise.all(options.map((option) => restored.cachedCleanup(option)));
      assert.deepEqual(pages.map(({ checkedAt, total }) => [checkedAt, total]), snapshots.map(({ checkedAt, total }) => [checkedAt, total]));
      assert.deepEqual(pages[1].files.map(({ name }) => name), [primary]);
      const fresh = await restored.refreshCleanup(options[1]);
      assert.equal(fresh.total, 2);
      const target = fresh.files.find(({ name }) => name === primary);
      assert.deepEqual(await restored.deleteCleanupFile({ nodeId: target.nodeId, fileId: target.id, version: target.deleteVersion }), { warning: null });
      const updated = await Promise.all(options.map((option) => restored.cachedCleanup(option)));
      assert.deepEqual(updated.map(({ total }) => total), [0, 1, 0, 0, 0]);
      assert.equal(updated[1].checkedAt, fresh.checkedAt);
      assert.equal(updated[0].checkedAt, snapshots[0].checkedAt);
      assert.deepEqual(updated[1].files.map(({ name }) => name), ['Screenshot new.png']);
    } finally {
      restored.closeNodeIndexes();
      reopened.close();
    }
  });
});

test('global catalog paginates across nodes and ranks semantic matches within the selected scope', async () => {
  await withService(async ({ root, service }) => {
    const modelId = 'chinese-clip-vit-b16-int8';
    let requests = 0;
    service.clipQueryEncoder = async (query, model) => {
      requests++;
      assert.equal(query, '森林里的小鹿');
      assert.equal(model, modelId);
      return [1, 0];
    };
    for (const [nodeId, cosine] of [['a', 0.25], ['b', 0.9]]) {
      const folder = join(root, nodeId);
      await mkdir(folder);
      await writeFile(join(folder, `${nodeId}.jpg`), 'test picture');
      await writeFile(join(folder, 'notes.txt'), 'text');
      service.mutateGraph((graph) => graph.addNode({ id: nodeId, type: 'folder', name: nodeId }));
      service.setNodeConfig(nodeId, { root: folder });
      const files = await service.scanNode(nodeId);
      service.saveMediaAnalysis({
        fileId: files.find((file) => file.mediaType === 'image').id,
        analysis: {
          type: 'image',
          embedding: { model: modelId, vector: [cosine, Math.sqrt(1 - cosine ** 2)] },
        },
      });
    }
    try {
      const page = await service.browseCatalog({ limit: 2, offset: 1 });
      assert.equal(page.total, 4);
      assert.deepEqual(page.files.map((file) => [file.nodeId, file.name]), [['a', 'notes.txt'], ['b', 'b.jpg']]);
      const other = await service.browseCatalog({ mediaType: 'other', limit: 2, offset: 0 });
      assert.equal(other.total, 2);
      assert.ok(other.files.every((file) => file.name === 'notes.txt'));
      assert.ok(other.files.every((file) => !file.clipVectors && !file.tags.length));
      const query = { query: '森林里的小鹿', mediaType: 'image', limit: 10 };
      const search = await service.searchCatalog(query);
      assert.deepEqual(search.files.map((file) => file.nodeId), ['b', 'a']);
      assert.ok(search.files.every((file) => file.clipVectors === 1 && file.clipModels[0] === modelId));
      assert.ok(search.files.every((file) => file.timestampS === undefined));
      assert.deepEqual(search.coverage, { totalNodes: 2, fileNodes: 2, visualNodes: 2, visualUnavailable: false });
      assert.ok(search.files.every((file) => file.matches.join() === 'visual'));
      const scoped = await service.searchCatalog({ ...query, nodeId: 'a', limit: 1 });
      assert.deepEqual(scoped.files.map((file) => file.nodeId), ['a']);
      assert.equal(requests, 1, 'filter changes reuse the query vector');
      assert.deepEqual(await service.searchCatalog({ ...query, mediaType: 'video' }), {
        files: [], coverage: { totalNodes: 2, fileNodes: 2, visualNodes: 0, visualUnavailable: false },
      });

      const library = join(root, 'library');
      const leaf = join(library, 'photos', 'travel');
      await mkdir(leaf, { recursive: true });
      await writeFile(join(leaf, 'trip.jpg'), 'test picture');
      await mkdir(join(library, 'photos-old'));
      await writeFile(join(library, 'photos-old', 'trip.jpg'), 'another picture');
      const { node: parent } = await service.createManagedNode({ type: 'folder' }, { root: library });
      await service.waitForDirectoryDiscovery(parent.id);
      const folders = service.directoryTopologies()[parent.id].entries;
      const photos = folders.find(({ path }) => path === 'photos');
      const travel = folders.find(({ path }) => path === 'photos/travel');
      const oldPhotos = folders.find(({ path }) => path === 'photos-old');
      await service.scanNode(oldPhotos.id);
      service.updateNode(parent.id, { name: '家庭资料' });
      service.updateNode(photos.id, { name: '相册' });
      const [file] = await service.scanNode(travel.id);
      service.saveMediaAnalysis({
        fileId: file.id,
        analysis: { type: 'image', embedding: { model: modelId, vector: [1, 0] } },
      });
      const nodePath = '家庭资料 / 相册 / travel';
      const nestedPage = await service.browseCatalog({ nodeId: travel.id, limit: 10, offset: 0 });
      assert.deepEqual(nestedPage.files.map((entry) => entry.nodePath), [nodePath]);
      const albumPage = await service.browseCatalog({ nodeId: photos.id, limit: 10, offset: 0 });
      assert.deepEqual(albumPage.files.map(({ id }) => id), [file.id], 'similarly named sibling is outside this branch');
      const rootPage = await service.browseCatalog({ nodeId: parent.id, limit: 1, offset: 1 });
      assert.equal(rootPage.total, 2);
      assert.equal(rootPage.files.length, 1);
      const nestedSearch = await service.searchCatalog({ ...query, nodeId: travel.id });
      assert.deepEqual(nestedSearch.files.map((entry) => entry.nodePath), [nodePath]);
      const rootSearch = await service.searchCatalog({ ...query, nodeId: parent.id });
      assert.deepEqual(rootSearch.files.map(({ id }) => id), [file.id]);
      const albumSearch = await service.searchCatalog({ query: 'trip.jpg', nodeId: photos.id, match: 'filename' });
      assert.deepEqual(albumSearch.files.map(({ id }) => id), [file.id]);
      const pathSearch = await service.searchCatalog({ query: '相册/travel', nodeId: travel.id });
      assert.deepEqual(pathSearch.files.map(({ name, matches }) => [name, matches]), [['trip.jpg', ['path']]]);
      assert.equal(page.files[0].nodePath, 'a');
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('hybrid catalog finds ordinary files, combines evidence, and drops weak visual matches', async () => {
  await withService(async ({ root, service }) => {
    const model = 'chinese-clip-vit-b16-int8';
    const files = ['海边旅行.mp4', '海边.txt', 'wave.jpg', 'weak.jpg', '旅行报销.txt'];
    for (const name of files) await writeFile(join(root, name), 'test asset');
    service.mutateGraph((graph) => graph.addNode({ id: 'travel', type: 'folder', name: '旅行记录' }));
    service.setNodeConfig('travel', { root });
    service.clipQueryEncoder = async (query) => {
      if (query === '海边.txt' || query === '退潮' || query === '日落') throw new Error('model offline');
      return query === '海边' ? [1, 0, 0] : [0, 0, 1];
    };
    const scanned = await service.scanNode('travel');
    const fileId = (name) => scanned.find((file) => file.name === name).id;
    service.saveMediaAnalysis({
      fileId: fileId(files[0]),
      analysis: {
        type: 'video', embedding: { model },
        keyframes: [{ timestamp_s: 1, embedding: { vector: [0, 1, 0] } }, { timestamp_s: 17, embedding: { vector: [1, 0, 0] } }],
        tags: { items: [{ name: '海滩', score: 0.9 }, { name: '日落', score: 0.8 }] },
      },
    });
    for (const [name, vector] of [[files[2], [0.9, 0.43589, 0]], [files[3], [0.1, 0.994987, 0]]]) {
      service.saveMediaAnalysis({ fileId: fileId(name), analysis: { type: 'image', embedding: { model, vector } } });
    }
    await service.editMediaTags('rename', '海滩', '海边');
    const search = (query, mediaType, match, limit) => service.searchCatalog({ query, mediaType, match, limit, nodeId: 'travel' });
    const hit = (result) => result.files.map(({ name, matches }) => [name, matches]);
    const mixed = await search('海边');
    assert.deepEqual(hit(mixed), [
      [files[0], ['filename', 'tag', 'visual']], [files[1], ['filename']], [files[2], ['visual']],
    ]);
    assert.equal(mixed.files[0].timestampS, 17);
    assert.deepEqual(hit(await search('海边', null, 'filename')), [hit(mixed)[0], hit(mixed)[1]]);
    assert.deepEqual(hit(await search('海边', null, 'tag')), [hit(mixed)[0]]);
    assert.deepEqual(hit(await search('海边', 'image', 'visual', 1)), [hit(mixed)[2]]);
    assert.deepEqual(hit(await search('海边', 'other', 'visual')), []);
    assert.deepEqual(hit(await search('旅行', null, 'path', 1)), [[files[1], ['path']]]);
    const exact = await search('海边.txt');
    assert.deepEqual(hit(exact), [[files[1], ['filename']]]);
    assert.deepEqual(exact.coverage, { totalNodes: 1, fileNodes: 1, visualNodes: 0, visualUnavailable: true });
    const other = await search('海边', 'other');
    assert.deepEqual(hit(other), [[files[1], ['filename']]]);
    assert.equal(other.coverage.visualNodes, 0);
    assert.equal(other.coverage.visualUnavailable, false);
    assert.deepEqual(hit(await search('旅行记录 / 海边.txt', 'other')), [[files[1], ['path']]]);
    assert.deepEqual(hit(await search('海滩')), []);
    await service.editMediaTags('rename', '海边', '退潮');
    assert.deepEqual(hit(await search('退潮')), [[files[0], ['tag']]]);
    await service.editMediaTags('delete', '日落');
    assert.deepEqual(hit(await search('日落')), []);
    assert.deepEqual(hit(await search('古代城墙')), []);
  });
});

test('media tags combine nodes and keep edits through another analysis and a database reopen', async () => {
  await withService(async ({ database, root, service }) => {
    const model = 'chinese-clip-vit-b16-int8';
    const files = [];
    const counts = (result) => Object.fromEntries(result.tags.map(({ name, fileCount }) => [name, fileCount]));
    const analyze = (instance, fileId, modelId = model) => instance.saveMediaAnalysis({
      fileId,
      analysis: {
        type: 'image',
        embedding: { model: modelId, vector: [1, 0] },
        tags: { items: [{ name: '海滩', score: 0.9 }, { name: '夕阳', score: 0.8 }] },
      },
    });
    try {
      const builtIn = counts(await service.listMediaTags());
      assert.equal(Object.keys(builtIn).length, 94);
      assert.equal(builtIn['旅行'], 0);
      assert.ok(Object.values(builtIn).every((count) => count === 0));
      for (const nodeId of ['a', 'b']) {
        const folder = join(root, nodeId);
        await mkdir(folder);
        await writeFile(join(folder, 'photo.jpg'), 'test picture');
        service.mutateGraph((graph) => graph.addNode({ id: nodeId, type: 'folder', name: nodeId }));
        service.setNodeConfig(nodeId, { root: folder });
        const [file] = await service.scanNode(nodeId);
        files.push(file.id);
        analyze(service, file.id);
      }
      analyze(service, files[0], 'chinese-clip-vit-b16-fp32');
      const analyzed = { ...builtIn, 海滩: 2, 夕阳: 2 };
      assert.deepEqual(counts(await service.listMediaTags()), analyzed);
      const custom = { ...analyzed, 家庭旅行: 0 };
      assert.deepEqual(counts(await service.editMediaTags('create', ' 家庭旅行 ')), custom);
      await assert.rejects(service.editMediaTags('create', '旅行'), { code: 'MEDIA_TAG_EXISTS' });
      await assert.rejects(service.editMediaTags('create', ''), { code: 'INVALID_MEDIA_TAG' });
      await assert.rejects(service.editMediaTags('rename', '海滩', '旅行'), { code: 'MEDIA_TAG_EXISTS' });
      const renamed = { ...custom, 海边: 2 };
      delete renamed['海滩'];
      assert.deepEqual(counts(await service.editMediaTags('rename', '海滩', '海边')), renamed);
      const edited = { ...renamed, 旅途: 0 };
      delete edited['夕阳'];
      delete edited['旅行'];
      delete edited['猫'];
      await service.editMediaTags('rename', '旅行', '旅途');
      await service.editMediaTags('delete', '猫');
      assert.deepEqual(counts(await service.editMediaTags('delete', '夕阳')), edited);
      await assert.rejects(service.editMediaTags('delete', '夕阳'), { code: 'MEDIA_TAG_NOT_FOUND' });
      analyze(service, files[0]);
      assert.deepEqual(service.getNodeDatabase('a').files[0].index.tags.map(({ name }) => name), ['海边']);
      const catalog = await service.browseCatalog({ offset: 0, limit: 10 });
      assert.deepEqual(
        catalog.files.map(({ nodeId, clipVectors, tags }) => [nodeId, clipVectors, tags]),
        [['a', 2, ['海边']], ['b', 1, ['海边']]],
      );
      for (const offset of [0, 1]) {
        const category = await service.browseCatalog({ tag: '海边', offset, limit: 1 });
        assert.equal(category.total, 2);
        assert.deepEqual(category.files.map(({ id, tags }) => [id, tags]), [[files[offset], ['海边']]]);
      }
      for (const tag of ['海滩', '海', '夕阳', '家庭旅行']) {
        const category = await service.browseCatalog({ tag, offset: 0, limit: 10 });
        assert.equal(category.total, 0);
        assert.deepEqual(category.files, []);
      }
      assert.equal(service.searchMedia({ modelId: model, text: '海边' }).length, 2);
      assert.equal(service.searchMedia({ modelId: model, text: '海滩' }).length, 0);
      assert.equal(service.searchMedia({ modelId: model, vector: [1, 0] }).length, 2);

      service.closeNodeIndexes();
      const repository = await CalculateRepository.open(database);
      const reopened = new CalculateService(repository);
      try {
        assert.deepEqual(counts(await reopened.listMediaTags()), edited);
      } finally {
        reopened.closeNodeIndexes();
        repository.close();
      }
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('editing a node ID preserves its graph connections and task history', async () => {
  await withService(async ({ service, repository }) => {
    for (const id of ['source', 'target']) {
      service.mutateGraph((graph) => graph.addNode({ id, name: id, type: 'folder' }));
    }
    service.mutateGraph((graph) => graph.addEdge({
      id: 'transfer', sourceId: 'source', targetId: 'target',
    }));
    const originalTask = repository.getSyncTaskForEdge('transfer');
    assert.throws(() => service.updateNode('source', { id: 'target' }), { code: 'GRAPH_NODE_EXISTS' });
    assert.throws(() => service.updateNode('source', { id: 'invalid/id' }), { code: 'GRAPH_INVALID_NODE' });
    assert.throws(() => service.updateNode('source', { id: 'archive', role: 'sink' }), { code: 'GRAPH_ROLE_MISMATCH' });
    repository.upsertFiles('source', [{ id: 'original-file', path: 'photo.jpg', name: 'photo.jpg', kind: 'file' }], 'scan');
    service.updateNode('source', { id: 'archive', name: '归档来源' });
    service.updateNode('target', { id: 'backup' });

    const reopened = new CalculateService(repository);
    assert.throws(() => reopened.graph.getNode('source'), { code: 'GRAPH_NODE_NOT_FOUND' });
    assert.equal(reopened.graph.getEdge('transfer').sourceId, 'archive');
    assert.equal(reopened.graph.getEdge('transfer').targetId, 'backup');
    const [task] = reopened.listSyncTasks();
    assert.equal(task.id, originalTask.id);
    assert.deepEqual([task.edgeId, task.sourceNodeId, task.targetNodeId], ['transfer', 'archive', 'backup']);
    assert.equal(reopened.getNodeDatabase('archive').files[0].id, 'original-file');
    assert.equal(reopened.updateNode('archive', { id: 'source' }).id, 'source');
  });
});

test('creating an edge saves exactly one draft task and removing the edge keeps its cancelled record', async () => {
  await withService(async ({ service, repository }) => {
    for (const id of ['source', 'target']) {
      service.mutateGraph((graph) => graph.addNode({ id, name: id, type: 'folder' }));
    }
    const edge = { id: 'transfer', sourceId: 'source', targetId: 'target' };
    repository.db.exec(`
      CREATE TRIGGER fail_task_write BEFORE INSERT ON sync_tasks
      BEGIN SELECT RAISE(ABORT, 'task write failed'); END;
    `);
    assert.throws(() => service.mutateGraph((graph) => graph.addEdge(edge)), /task write failed/);
    assert.equal(service.snapshot().edges.length, 0);
    assert.equal(repository.loadGraph().edges.length, 0);
    repository.db.exec('DROP TRIGGER fail_task_write');
    service.mutateGraph((graph) => graph.addEdge(edge));
    const [task] = service.listSyncTasks();
    assert.deepEqual([task.edgeId, task.sourceNodeId, task.targetNodeId, task.state, task.sourcePath], [
      'transfer', 'source', 'target', 'draft', null,
    ]);
    assert.throws(() => service.createSyncTask({
      edgeId: edge.id, sourceNodeId: edge.sourceId, targetNodeId: edge.targetId,
    }), { code: 'GRAPH_EDGE_EXISTS' });
    assert.throws(() => service.mutateGraph((graph) => graph.addEdge(edge)), { code: 'GRAPH_EDGE_EXISTS' });
    assert.equal(service.listSyncTasks().length, 1);
    service.mutateGraph((graph) => graph.removeEdge(edge.id));
    assert.equal(repository.getSyncTask(task.id).state, 'cancelled');
    assert.equal(repository.getSyncTask(task.id).edgeId, null);
    service.mutateGraph((graph) => graph.addEdge(edge));
    assert.notEqual(repository.getSyncTaskForEdge(edge.id).id, task.id);
    service.mutateGraph((graph) => graph.removeNode('source', { cascade: true }));
    assert.equal(service.listSyncTasks().length, 0);
  });
});

test('migrating legacy tasks associates the latest record and backfills a missing edge task', async () => {
  await withService(async ({ database, repository, service }) => {
    for (const id of ['a', 'b', 'c']) {
      service.mutateGraph((graph) => graph.addNode({ id, name: id, type: 'folder' }));
    }
    service.mutateGraph((graph) => {
      graph.addEdge({ id: 'ab', sourceId: 'a', targetId: 'b' });
      graph.addEdge({ id: 'bc', sourceId: 'b', targetId: 'c' });
    });
    repository.db.exec("DROP INDEX sync_tasks_edge_idx; DELETE FROM sync_tasks;");
    for (const [id, updatedAt] of [['earlier', '2020-01-01'], ['latest', '2020-01-02']]) {
      repository.createSyncTask({ id, edgeId: 'ab', sourceNodeId: 'a', targetNodeId: 'b', sourcePath: id });
      repository.db.prepare('UPDATE sync_tasks SET updated_at = ? WHERE id = ?').run(updatedAt, id);
    }
    const migrated = await CalculateRepository.open(database);
    try {
      assert.equal(migrated.getSyncTaskForEdge('ab').id, 'latest');
      assert.equal(migrated.getSyncTask('earlier').edgeId, null);
      assert.equal(migrated.getSyncTask('earlier').sourcePath, 'earlier');
      assert.equal(migrated.getSyncTaskForEdge('bc').state, 'draft');
      const reopened = await CalculateRepository.open(database);
      try {
        assert.deepEqual(reopened.listSyncTasks(), migrated.listSyncTasks());
      } finally { reopened.close(); }
    } finally { migrated.close(); }
  });
});

test('baidu authorization requires a public HTTPS State API callback', async () => {
  await withService(async ({ repository }) => {
    for (const redirectUri of [
      '',
      'http://127.0.0.1:4190/api/baidu/oauth/callback',
      'http://state.example.test/api/baidu/oauth/callback',
    ]) {
      const service = new CalculateService(repository, {
        clipAnalyzer: null,
        baiduOAuthConfig: {
          appKey: 'server-key',
          secretKey: 'server-secret',
          redirectUri,
        },
      });
      assert.equal(service.baiduAuthorizationStatus().configured, false);
      await assert.rejects(
        service.beginBaiduAuthorization({ name: '百度网盘' }),
        (error) => error.code === 'GRAPH_INVALID_NODE'
          && /公共 HTTPS|未配置/.test(error.message),
      );
    }
    assert.deepEqual(repository.listBaiduConnections(), []);
  });
});

test('baidu authorization can auto-start a callback tunnel', async () => {
  await withService(async ({ repository }) => {
    let stopped = false;
    const service = new CalculateService(repository, {
      clipAnalyzer: null,
      baiduOAuthConfig: { appKey: 'server-key', secretKey: 'server-secret' },
      ngrokTunnel: {
        isAvailable: async () => true,
        start: async () => ({ url: 'https://abc-123.ngrok-free.app', stop: () => { stopped = true; } }),
      },
    });
    assert.equal(
      service.baiduAuthorizationStatus().error,
      '百度授权回调尚未配置：请在服务端设置 BAIDU_OAUTH_REDIRECT_URI',
    );
    const status = await service.startBaiduCallbackTunnel();
    assert.equal(status.error, null);
    assert.equal(status.callbackOrigin, 'https://abc-123.ngrok-free.app');
    assert.equal(status.configured, true);
    assert.deepEqual(status.tunnel, { running: true, url: 'https://abc-123.ngrok-free.app' });
    const again = await service.startBaiduCallbackTunnel();
    assert.equal(again.tunnel.running, true);
    service.stopBaiduCallbackTunnel();
    assert.equal(stopped, true);
    assert.equal(service.baiduAuthorizationStatus().tunnel.running, false);
  });
});

test('baidu callback tunnel reports when ngrok is missing', async () => {
  await withService(async ({ repository }) => {
    const service = new CalculateService(repository, {
      clipAnalyzer: null,
      ngrokTunnel: {
        isAvailable: async () => false,
        start: async () => { throw new Error('should not start'); },
      },
    });
    await assert.rejects(service.startBaiduCallbackTunnel(), /未检测到 ngrok/);
  });
});

test('baidu callback tunnel can be installed via the service', async () => {
  await withService(async ({ repository }) => {
    let installed = false;
    const service = new CalculateService(repository, {
      clipAnalyzer: null,
      ngrokTunnel: {
        isAvailable: async () => installed,
        start: async () => { throw new Error('should not start'); },
        install: async () => { installed = true; },
      },
    });
    assert.equal((await service.installBaiduCallbackTunnel()).installed, true);
  });
});

test('legacy baidu node token migrates to a shared connection record', async () => {
  await withService(async ({ repository, service }) => {
    service.mutateGraph((graph) => graph.addNode({
      id: 'legacy-cloud',
      type: 'baidu',
      name: 'Legacy Cloud',
      role: 'sink',
    }));
    service.setNodeConfig('legacy-cloud', {
      appKey: 'legacy-key',
      secretKey: 'legacy-secret',
      appName: 'LegacyApp',
      rootPath: '/apps/LegacyApp/照片',
      token: {
        access_token: 'legacy-access',
        refresh_token: 'legacy-refresh',
        expires_at: Date.now() + 60_000,
      },
    });
    const migrated = new CalculateService(repository, { clipAnalyzer: null });
    assert.deepEqual(migrated.getNodeConfig('legacy-cloud'), {
      connectionId: 'legacy-legacy-cloud',
      rootPath: '/apps/LegacyApp/照片',
    });
    const privateConnection = repository.getBaiduConnectionConfig('legacy-legacy-cloud');
    assert.deepEqual(
      privateConnection.config.legacyToken.authorized_paths,
      ['/apps/LegacyApp/照片'],
    );
    assert.equal(privateConnection.config.token, null);
    await assert.rejects(
      migrated.completeBaiduAuthorization({ code: null, state: null }),
      /授权 state 无效或已过期/,
    );
    assert.deepEqual(repository.getBaiduConnectionConfig('legacy-legacy-cloud'), privateConnection);
    assert.equal(migrated.listBaiduConnections()[0].state, 'error');
    assert.equal(migrated.listBaiduConnections()[0].requiresNewAuthorization, true);
    assert.match(migrated.listBaiduConnections()[0].authError, /旧授权协议/);
    assert.equal(migrated.listBaiduConnections()[0].hasRefreshToken, false);
  });
});

test('sync tasks and media vectors are state owned by calculate', async () => {
  await withService(async ({ root, service }) => {
    const sourceRoot = join(root, 'source');
    const targetRoot = join(root, 'target');
    await Promise.all([mkdir(sourceRoot), mkdir(targetRoot)]);
    await writeFile(join(sourceRoot, 'photo.jpg'), 'image');
    for (const [id, role, nodeRoot] of [
      ['source', 'source', sourceRoot],
      ['target', 'sink', targetRoot],
    ]) {
      service.mutateGraph((graph) => graph.addNode({
        id,
        type: 'folder',
        name: id,
        role,
      }));
      service.setNodeConfig(id, { root: nodeRoot });
    }
    service.mutateGraph((graph) => graph.addEdge({
      id: 'archive',
      sourceId: 'source',
      targetId: 'target',
    }));
    const [task] = service.listSyncTasks();
    assert.equal(task.state, 'draft');
    assert.equal(service.updateSyncTask(task.id, { state: 'running', progress: { bytes: 2 } }).state, 'running');

    const [file] = await service.scanNode('source');
    const indexed = service.saveMediaAnalysis({
      fileId: file.id,
      analysis: {
        schema_version: '1.0',
        type: 'image',
        media: { width: 640, height: 480 },
        embedding: {
          model: 'chinese-clip-test',
          dim: 3,
          normalized: true,
          encoding: 'float32',
          vector: [1, 0, 0],
        },
        tags: {
          model: 'chinese-clip-test',
          items: [{ name: '海边', score: 0.9, category: '场景' }],
        },
      },
    });
    assert.deepEqual(indexed, {
      fileId: file.id,
      indexed: true,
      algorithm: 'clip',
      modelId: 'chinese-clip-test',
      vectors: 1,
      tags: 1,
    });
    assert.equal(service.searchMedia({
      modelId: 'chinese-clip-test',
      vector: [0.9, 0.1, 0],
    })[0].fileId, file.id);
    assert.equal(service.searchMedia({
      modelId: 'chinese-clip-test',
      text: '海',
    })[0].name, 'photo.jpg');
    const preview = await service.prepareMediaContent(file.id);
    assert.equal(preview.type, 'image');
    assert.equal(preview.quality, 'original');
    assert.equal(await readFile(preview.path, 'utf8'), 'image');
    const nodeDatabase = service.getNodeDatabase('source');
    assert.equal(nodeDatabase.summary.fingerprintedFiles, 1);
    assert.equal(nodeDatabase.summary.embeddedFiles, 1);
    assert.equal(nodeDatabase.summary.embeddingVectors, 1);
    assert.equal(nodeDatabase.summary.classifiedFiles, 1);
    assert.equal(nodeDatabase.summary.tags, 1);
    assert.deepEqual(nodeDatabase.models, [{
      id: 'chinese-clip-test',
      algorithm: 'clip',
      dim: 3,
      vectors: 1,
      files: 1,
    }]);
    assert.equal(nodeDatabase.files[0].index.tags[0].category, '场景');

    assert.throws(
      () => service.saveMediaAnalysis({
        fileId: file.id,
        modelId: 'other-model',
        frames: [{ vector: [1, 0, 0] }],
      }),
      (error) => error.code === 'INVALID_MEDIA_ANALYSIS',
    );

    service.mutateGraph((graph) => graph.updateNode('source', { name: 'Renamed' }));
    assert.equal(service.listFiles({ nodeId: 'source' }).length, 1);
    assert.equal(service.listSyncTasks({})[0].id, task.id);
  });
});
