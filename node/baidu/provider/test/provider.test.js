import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../index.js';
import { authorize, md5, withLab } from './helpers.js';

test('配置 → OAuth → 令牌持久化，status 不泄漏密钥', async () => {
  await withLab(async ({ dir, mock, store, provider }) => {
    assert.equal((await provider.status()).state, 'unconfigured');
    await assert.rejects(provider.quota(), (error) => error.code === ERROR_CODES.NOT_CONFIGURED);

    const configured = await provider.configure({
      appKey: 'test-app-key',
      secretKey: 'test-secret',
      redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
      rootPath: '/apps/demo',
    });
    assert.equal(configured.state, 'configured');
    assert.equal(configured.root, '');
    assert.equal(configured.oauth.redirectUri, 'http://127.0.0.1:4190/api/baidu/oauth/callback');

    const auth = await provider.beginAuth();
    const url = new URL(auth.url);
    assert.equal(url.pathname, '/union/oauth/authorize');
    assert.equal(url.searchParams.get('client_id'), 'test-app-key');
    assert.equal(url.searchParams.get('redirect_uri'), configured.oauth.redirectUri);
    assert.equal(url.searchParams.get('scope'), 'nd_open_read,nd_open_write');
    assert.equal(url.searchParams.get('state'), auth.state);
    assert.equal(url.searchParams.get('show_dir'), '1');

    const authorized = await provider.completeAuth('code-123', auth.state);
    assert.equal(authorized.state, 'authorized');
    assert.deepEqual(authorized.authorizedPaths, ['/apps/demo']);

    const raw = JSON.parse(await readFile(store.file, 'utf8'));
    assert.equal(raw.token.access_token, mock.state.lastAccessToken);
    assert.equal((await stat(store.file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, '.data'))).mode & 0o777, 0o700);

    const serialized = JSON.stringify(await provider.status());
    assert.equal(serialized.includes('test-secret'), false);
    assert.equal(serialized.includes(raw.token.access_token), false);
    assert.equal(serialized.includes(raw.token.refresh_token), false);

    await provider.disconnect();
    assert.equal((await provider.status()).state, 'configured');
  });
});

test('quota / list / mkdir：authorized_paths 边界与目录操作', async () => {
  await withLab(async ({ mock, provider }) => {
    await authorize(provider);
    const meta = await provider.quota();
    assert.equal(meta.quota.used, 250_000);
    assert.equal(meta.user.baidu_name, 'lab-user');

    const root = await provider.list();
    assert.equal(root.dir, '/apps/demo');
    assert.deepEqual(root.list, []);
    assert.equal(mock.state.dirs.has('/apps/demo'), true);

    const created = await provider.mkdir(null, '相册');
    assert.equal(created.path, '/apps/demo/相册');
    assert.equal(mock.state.dirs.has('/apps/demo/相册'), true);
    assert.equal((await provider.list('/apps/demo/相册')).dir, '/apps/demo/相册');

    await assert.rejects(provider.list('/apps/other'), (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP);
    await assert.rejects(provider.list('../escape'), (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP);
    await assert.rejects(provider.mkdir(null, '../x'), (error) => error.code === ERROR_CODES.INVALID_NAME);
    await assert.rejects(provider.mkdir(null, 'a/b'), (error) => error.code === ERROR_CODES.INVALID_NAME);
  });
});

test('可将节点根目录限制到已授权目录内的指定子目录', async () => {
  await withLab(async ({ mock, provider }) => {
    await provider.configure({
      appKey: 'test-app-key',
      secretKey: 'test-secret',
      redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
      rootPath: '/apps/demo/相册',
    });
    mock.state.appRoot = '/apps/demo/相册';
    const auth = await provider.beginAuth();
    await provider.completeAuth('code-123', auth.state);
    mock.state.dirs.add('/apps/demo/相册');

    const status = await provider.status();
    assert.equal(status.root, '/apps/demo/相册');
    assert.equal((await provider.list()).dir, '/apps/demo/相册');
    assert.equal((await provider.mkdir(null, '2026')).path, '/apps/demo/相册/2026');

    await assert.rejects(
      provider.list('/apps/demo'),
      (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP,
    );
    await assert.rejects(
      provider.list('../其他目录'),
      (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP,
    );
  });
});

test('节点根目录不能越过 authorized_paths', async () => {
  await withLab(async ({ provider }) => {
    await provider.configure({
      appKey: 'test-app-key',
      secretKey: 'test-secret',
      redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
      rootPath: '/照片',
    });
    const auth = await provider.beginAuth();
    await assert.rejects(
      provider.completeAuth('code-123', auth.state),
      (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP,
    );
  });
});

test('分片上传全链路：precreate → locateupload → superfile2 ×3 → create → 校验', async () => {
  await withLab(async ({ dir, mock, provider }) => {
    await authorize(provider);
    const content = Buffer.alloc(2 * 1024 * 1024 + 12345, 0x5a);
    const local = join(dir, 'holiday.bin');
    await writeFile(local, content);
    mock.state.remoteMd5 = md5(content);
    mock.state.fileContent = content;

    const progress = [];
    const receipt = await provider.upload(local, { onProgress: (event) => progress.push(event.phase) });
    assert.equal(receipt.remotePath, '/apps/demo/holiday.bin');
    assert.equal(receipt.size, content.length);
    assert.equal(receipt.md5, md5(content));
    assert.equal(receipt.chunkCount, 3);
    assert.equal(receipt.rapidUpload, false);
    assert.equal(receipt.verified, true);
    assert.ok(receipt.fsId);

    const xpanMethods = mock.state.calls
      .filter((call) => call.path === '/rest/2.0/xpan/file')
      .map((call) => call.query.method);
    assert.deepEqual(
      xpanMethods.filter((method) => ['precreate', 'create'].includes(method)),
      ['precreate', 'create'],
    );
    assert.deepEqual(
      mock.state.uploadParts.map((part) => part.partseq),
      [0, 1, 2],
    );
    assert.equal(mock.state.lastBlocks.length, 3);
    assert.ok(progress.includes('hashing'));
    assert.ok(progress.includes('uploading'));
    assert.ok(progress.includes('verifying'));
    assert.equal(mock.state.files.get('/apps/demo/holiday.bin').size, content.length);
    assert.equal(typeof provider.delete, 'undefined');
  });
});

test('秒传：block_list 为空时跳过 locateupload / superfile2', async () => {
  await withLab(async ({ dir, mock, provider }) => {
    await authorize(provider);
    mock.state.rapid = true;
    const content = Buffer.from('tiny rapid upload payload');
    const local = join(dir, 'tiny.txt');
    await writeFile(local, content);
    mock.state.remoteMd5 = md5(content);
    mock.state.fileContent = content;

    const receipt = await provider.upload(local);
    assert.equal(receipt.rapidUpload, true);
    assert.equal(receipt.verified, true);
    assert.equal(
      mock.state.calls.some((call) => call.path === '/rest/2.0/pcs/superfile2'),
      false,
    );
  });
});

test('远端 MD5 不一致时校验失败，不产生 verified 回执', async () => {
  await withLab(async ({ dir, mock, provider }) => {
    await authorize(provider);
    mock.state.remoteMd5 = '0'.repeat(32);
    const local = join(dir, 'bad.bin');
    await writeFile(local, Buffer.from('content'));
    await assert.rejects(provider.upload(local), (error) => {
      assert.equal(error.code, ERROR_CODES.VERIFY_FAILED);
      assert.equal(error.details.checks.md5, false);
      return true;
    });
  });
});

test('上传后可 stat / verify / download，并校验下载 MD5', async () => {
  await withLab(async ({ dir, mock, provider }) => {
    await authorize(provider);
    const content = Buffer.alloc(64 * 1024, 0x31);
    const local = join(dir, 'photo.jpg');
    await writeFile(local, content);
    mock.state.remoteMd5 = md5(content);
    mock.state.fileContent = content;

    const receipt = await provider.upload(local);
    const entry = await provider.stat('/apps/demo/photo.jpg');
    assert.equal(Number(entry.fs_id), Number(receipt.fsId));

    const verified = await provider.verify({
      fsId: receipt.fsId,
      size: content.length,
      md5: md5(content),
    });
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.checks, { size: true, md5: true });

    const byPath = await provider.verify('/apps/demo/photo.jpg');
    assert.equal(byPath.ok, true);

    const restored = join(dir, 'restored.jpg');
    const download = await provider.download(receipt.fsId, restored);
    assert.equal(download.verified, true);
    assert.equal(download.md5, md5(content));
    assert.deepEqual(await readFile(restored), content);

    await assert.rejects(
      provider.verify({ fsId: receipt.fsId, size: content.length + 1 }),
      (error) => error.code === ERROR_CODES.VERIFY_FAILED,
    );
  });
});

test('媒体预览只请求指定的字节范围并验证文件路径', async () => {
  await withLab(async ({ dir, mock, provider }) => {
    await authorize(provider);
    const content = Buffer.from('preview sample bytes');
    const local = join(dir, 'clip.mp4');
    await writeFile(local, content);
    mock.state.remoteMd5 = md5(content);
    mock.state.fileContent = content;
    const { fsId, remotePath } = await provider.upload(local);
    const { response, size } = await provider.openMedia(fsId, { expectedPath: remotePath, range: 'bytes=8-13' });
    assert.equal(size, content.length);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes 8-13/${size}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), content.subarray(8, 14));
    await assert.rejects(provider.openMedia(fsId, { expectedPath: '/apps/demo/other.mp4' }), { code: ERROR_CODES.NOT_FOUND });
  });
});

test('下载远端 MD5 不一致时删除临时文件并报错', async () => {
  await withLab(async ({ dir, mock, provider }) => {
    await authorize(provider);
    const content = Buffer.from('download mismatch');
    const local = join(dir, 'src.bin');
    await writeFile(local, content);
    mock.state.remoteMd5 = md5(content);
    mock.state.fileContent = content;
    const receipt = await provider.upload(local);

    mock.state.files.get('/apps/demo/src.bin').md5 = 'f'.repeat(32);
    const dest = join(dir, 'broken.bin');
    await assert.rejects(provider.download(receipt.fsId, dest), (error) => {
      assert.equal(error.code, ERROR_CODES.VERIFY_FAILED);
      return true;
    });
    await assert.rejects(stat(dest));
  });
});
