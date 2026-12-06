import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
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
    const groups = service.listDuplicates();
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].files.map((file) => file.nodeId), ['first', 'second']);
    assert.equal(groups[0].algorithm, 'sha256');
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
    assert.equal(database.summary.entries, 3);
    assert.equal(database.summary.files, 2);
    assert.equal(database.summary.directories, 1);
    assert.equal(database.summary.fingerprintedFiles, 2);
    assert.equal(database.summary.contentHashedFiles, 2);
    assert.equal(database.summary.mediaFiles, 1);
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

test('local folders can scan and analyze both media types with a cached index', async () => {
  await withService(async ({ root, repository, service }) => {
    const folder = join(root, 'source-folder');
    await mkdir(folder);
    // A regular file at the sidecar location makes it unwritable as a directory.
    const blocked = join(folder, '.cubby');
    await writeFile(blocked, 'leave this untouched');
    await writeFile(join(folder, 'image.jpg'), 'image');
    await writeFile(join(folder, 'video.mp4'), 'video');
    service.clipAnalyzer = async (paths) => paths.map((path) => path.endsWith('.jpg')
      ? { type: 'image', embedding: { model: 'test-clip', vector: [1, 0] } }
      : { type: 'video', embedding: { model: 'test-clip' }, keyframes: [{ embedding: { vector: [0, 1] } }] });

    const { node } = await service.createManagedNode({ type: 'folder' }, { root: folder });
    const indexed = await service.updateNodeDatabase(node.id);
    assert.equal(indexed.summary.files, 2);
    assert.equal(indexed.summary.embeddingVectors, 0);
    for (const mediaType of ['image', 'video']) {
      assert.equal((await service.startMediaAnalysis(node.id, { mediaType })).total, 1);
      assert.equal((await service.waitForMediaAnalysis(node.id, mediaType)).succeeded, 1);
    }
    assert.equal(await readFile(blocked, 'utf8'), 'leave this untouched');
    service.closeNodeIndexes();
    const restarted = new CalculateService(repository, { clipAnalyzer: null });
    try {
      assert.equal(restarted.getNodeDatabase(node.id).summary.embeddedFiles, 2);
      assert.equal((await restarted.nodeStatus(node.id)).indexStats.files, 2);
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
        secretKey: 'server-secret',
        redirectUri: 'https://state.example.test/api/baidu/oauth/callback',
      },
    });
    assert.deepEqual(service.baiduAuthorizationStatus(), {
      configured: true,
      callbackOrigin: 'https://state.example.test',
      error: null,
    });
    await assert.rejects(
      service.beginBaiduAuthorization({ name: '不完整的凭据', appKey: 'user-app-key' }),
      /请同时填写 AppKey 和 SecretKey/,
    );
    assert.deepEqual(service.listBaiduConnections(), []);
    const started = await service.beginBaiduAuthorization({
      name: '我的百度网盘',
      appKey: ' user-app-key ',
      secretKey: ' user-secret-key ',
    });
    assert.equal(started.authorization.url, 'https://example.test/oauth');
    assert.equal(started.connection.state, 'authorizing');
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
  });
});

test('manual Baidu credentials can start OAuth with only a server callback configured', async () => {
  await withService(async ({ repository }) => {
    const redirectUri = 'https://state.example.test/api/baidu/oauth/callback';
    const service = new CalculateService(repository, { baiduOAuthConfig: { redirectUri } });
    assert.deepEqual(service.baiduAuthorizationStatus(), {
      configured: false,
      callbackOrigin: 'https://state.example.test',
      error: null,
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
        path.endsWith('node.sqlite') ? remote.database : photo,
      ).digest('hex'),
      server_mtime: 1_700_000_000,
      thumbs: /\.jpg$/.test(path) ? { url3: `https://thumbnail0.baidupcs.com/${fsId}?rev=${remote.rejectUpload ? 0 : 1}` } : undefined,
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
          for (let i = 0; i < 198; i++) list.push(entry(`${remoteRoot}/note-${i}.txt`, false, photo.length, i + 3));
          list.push(entry(`${remoteRoot}/clip.mp4`, false, photo.length, 301));
          list.push(entry(`${remoteRoot}/later.jpg`, false, photo.length, 202));
          if (remote.directory) list.unshift(entry(`${remoteRoot}/.cubby`, true));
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
      upload: async (localFile, { remoteDir, fileName }) => {
        if (remote.rejectUpload) throw new Error('upload failed');
        remote.database = await readFile(localFile);
        remote.uploadedPath = `${remoteDir}/${fileName}`;
        return { remotePath: remote.uploadedPath, size: remote.database.length };
      },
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
    assert.equal(indexed.cloudSync, 'error');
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
          tags: { items: [] },
        };
      }),
    });
    const cachedCatalog = await resumed.browseCatalog({ mediaType: 'image', offset: 0, limit: 40 });
    assert.equal(cachedCatalog.total, 2);
    assert.equal(cachedCatalog.nodes[0].status, 'indexed');
    assert.deepEqual(remote.downloads, []);
    assert.equal((await resumed.loadNodeDatabase('cloud')).summary.files, 201);
    remote.rejectUpload = false;
    assert.equal((await resumed.startMediaAnalysis('cloud', { mediaType: 'image' })).total, 2);
    const analysis = await resumed.waitForMediaAnalysis('cloud', 'image');
    assert.equal(analysis.succeeded, 1);
    assert.equal(analysis.failures.length, 1);
    assert.equal(resumed.getNodeDatabase('cloud').cloudSync, null);
    resumed.clipAnalyzer = async (paths) => paths.map(() => ({
      type: 'image', embedding: { model: 'test-clip', vector: [1, 0] }, tags: { items: [] },
    }));
    assert.equal((await resumed.startMediaAnalysis('cloud', { mediaType: 'image', retry: true })).total, 1);
    assert.equal((await resumed.waitForMediaAnalysis('cloud', 'image')).succeeded, 1);
    assert.deepEqual(remote.downloads, []);
    assert.deepEqual(new Set(previews), new Set(['/1', '/202']));
    assert.equal(resumed.getMediaAnalysisStatus('cloud', 'video'), null);
    resumed.clipAnalyzer = async () => [{
      type: 'video', embedding: { model: 'test-clip' },
      keyframes: [{ embedding: { vector: [0, 1] } }],
    }];
    assert.equal((await resumed.startMediaAnalysis('cloud', { mediaType: 'video' })).total, 1);
    assert.equal((await resumed.waitForMediaAnalysis('cloud', 'video')).succeeded, 1);
    assert.deepEqual(remote.downloads, [301]);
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
    reconnected.closeNodeIndexes();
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
    for (const [nodeId, cosine] of [['a', 0.2], ['b', 0.9]]) {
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
      const query = { query: '森林里的小鹿', mediaType: 'image', limit: 10 };
      const search = await service.searchCatalog(query);
      assert.deepEqual(search.files.map((file) => file.nodeId), ['b', 'a']);
      assert.ok(search.files.every((file) => file.timestampS === undefined));
      assert.equal(search.hasAnalyzedMedia, true);
      const scoped = await service.searchCatalog({ ...query, nodeId: 'a', limit: 1 });
      assert.deepEqual(scoped.files.map((file) => file.nodeId), ['a']);
      assert.equal(requests, 1, 'filter changes reuse the query vector');
      assert.deepEqual(await service.searchCatalog({ ...query, mediaType: 'video' }), {
        files: [], hasAnalyzedMedia: false,
      });
    } finally {
      service.closeNodeIndexes();
    }
  });
});

test('media tags combine nodes and keep edits through another analysis and a database reopen', async () => {
  await withService(async ({ database, root, service }) => {
    const model = 'chinese-clip-vit-b16-int8';
    const files = [];
    const analyze = (instance, fileId, modelId = model) => instance.saveMediaAnalysis({
      fileId,
      analysis: {
        type: 'image',
        embedding: { model: modelId, vector: [1, 0] },
        tags: { items: [{ name: '海滩', score: 0.9 }, { name: '夕阳', score: 0.8 }] },
      },
    });
    try {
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
      const counts = (result) => Object.fromEntries(result.tags.map(({ name, fileCount }) => [name, fileCount]));
      assert.deepEqual(counts(await service.listMediaTags()), { 海滩: 2, 夕阳: 2 });
      assert.deepEqual(counts(await service.editMediaTags('create', ' 旅行 ')), { 海滩: 2, 夕阳: 2, 旅行: 0 });
      await assert.rejects(service.editMediaTags('create', '旅行'), { code: 'MEDIA_TAG_EXISTS' });
      await assert.rejects(service.editMediaTags('create', ''), { code: 'INVALID_MEDIA_TAG' });
      await assert.rejects(service.editMediaTags('rename', '海滩', '旅行'), { code: 'MEDIA_TAG_EXISTS' });
      assert.deepEqual(counts(await service.editMediaTags('rename', '海滩', '海边')), { 海边: 2, 夕阳: 2, 旅行: 0 });
      assert.deepEqual(counts(await service.editMediaTags('delete', '夕阳')), { 海边: 2, 旅行: 0 });
      await assert.rejects(service.editMediaTags('delete', '夕阳'), { code: 'MEDIA_TAG_NOT_FOUND' });
      analyze(service, files[0]);
      assert.deepEqual(service.getNodeDatabase('a').files[0].index.tags.map(({ name }) => name), ['海边']);
      assert.equal(service.searchMedia({ modelId: model, text: '海边' }).length, 2);
      assert.equal(service.searchMedia({ modelId: model, text: '海滩' }).length, 0);
      assert.equal(service.searchMedia({ modelId: model, vector: [1, 0] }).length, 2);

      service.closeNodeIndexes();
      const repository = await CalculateRepository.open(database);
      const reopened = new CalculateService(repository);
      try {
        assert.deepEqual(counts(await reopened.listMediaTags()), { 海边: 2, 旅行: 0 });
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
