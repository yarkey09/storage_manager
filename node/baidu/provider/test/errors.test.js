import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  BaiduError,
  BaiduProvider,
  ConfigStore,
  ERROR_CODES,
  normalizeAuthorizedPath,
  normalizeRemotePath,
  validateName,
} from '../index.js';
import { RETRY, authorize, makeProvider, withLab } from './helpers.js';

test('路径与名称规则', () => {
  assert.equal(normalizeAuthorizedPath('/照片/2026/..'), '/照片');
  assert.equal(normalizeRemotePath('相册/2024', '/apps/demo'), '/apps/demo/相册/2024');
  assert.equal(normalizeRemotePath('/apps/demo/x/../y', '/apps/demo'), '/apps/demo/y');
  assert.throws(
    () => normalizeAuthorizedPath('../x'),
    (error) => error.code === ERROR_CODES.INVALID_PATH,
  );
  assert.throws(
    () => normalizeRemotePath('/apps/other', '/apps/demo'),
    (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP,
  );
  assert.throws(
    () => normalizeRemotePath('/apps/demo/../../etc', '/apps/demo'),
    (error) => error.code === ERROR_CODES.PATH_OUTSIDE_APP,
  );
  assert.throws(
    () => validateName('a/b'),
    (error) => error.code === ERROR_CODES.INVALID_NAME,
  );
  assert.throws(
    () => validateName('a\0b'),
    (error) => error.code === ERROR_CODES.INVALID_NAME,
  );
});

test('令牌过期时只读配置拒绝刷新，可写配置自动 refresh', async () => {
  await withLab(async ({ mock, store, provider }) => {
    await authorize(provider);
    const raw = JSON.parse(await readFile(store.file, 'utf8'));
    raw.token.expires_at = Date.now() - 1000;
    raw.token.access_token = 'access-old';
    await store.save(raw);
    assert.equal((await provider.status()).state, 'expired');

    const readOnlyStore = new ConfigStore({ file: store.file, readOnly: true });
    const readOnlyProvider = makeProvider(readOnlyStore, mock);
    const callsBefore = mock.state.calls.length;
    await assert.rejects(
      readOnlyProvider.quota(),
      (error) => error.code === ERROR_CODES.NOT_AUTHORIZED,
    );
    assert.equal(mock.state.calls.length, callsBefore);

    const meta = await provider.quota();
    assert.equal(meta.quota.used, 250_000);
    const refreshed = JSON.parse(await readFile(store.file, 'utf8'));
    assert.match(refreshed.token.access_token, /^access-refreshed-/);
    assert.equal((await provider.status()).state, 'authorized');
  });
});

test('只读配置拒绝写入', async () => {
  await withLab(async ({ store }) => {
    const readOnly = new ConfigStore({ file: store.file, readOnly: true });
    await assert.rejects(
      readOnly.save({ appKey: 'a', secretKey: 'b', redirectUri: 'http://127.0.0.1/callback' }),
      (error) => error.code === ERROR_CODES.CONFIG_READ_ONLY,
    );
  });
});

test('凭据变更会清空旧令牌', async () => {
  await withLab(async ({ provider }) => {
    await authorize(provider);
    assert.equal((await provider.status()).state, 'authorized');
    const next = await provider.configure({
      appKey: 'another-key',
      secretKey: 'another-secret',
      redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
      rootPath: '/apps/demo',
    });
    assert.equal(next.state, 'configured');
    assert.equal(next.hasRefreshToken, false);
  });
});

test('HTTP 503 自动重试后成功', async () => {
  await withLab(async ({ mock, provider }) => {
    await authorize(provider);
    mock.state.failures.push({ path: '/api/quota', method: 'GET', status: 503, remaining: 2 });
    const meta = await provider.quota();
    assert.equal(meta.quota.used, 250_000);
    const attempts = mock.state.calls.filter((call) => call.path === '/api/quota').length;
    assert.equal(attempts, 3);
  });
});

test('HTTP 429 / 限流同样退避重试', async () => {
  await withLab(async ({ mock, provider }) => {
    await authorize(provider);
    mock.state.failures.push({
      path: '/api/quota',
      method: 'GET',
      status: 429,
      remaining: 1,
      body: { errno: 31034, errmsg: 'rate limited' },
    });
    const meta = await provider.quota();
    assert.equal(meta.quota.free, 750_000);
    assert.equal(mock.state.calls.filter((call) => call.path === '/api/quota').length, 2);
  });
});

test('配额不足映射为 BAIDU_QUOTA_EXCEEDED 且不重试', async () => {
  await withLab(async ({ mock, provider }) => {
    await authorize(provider);
    mock.state.businessErrors.push({
      path: '/rest/2.0/xpan/file',
      method: 'GET',
      remaining: 1,
      data: { errno: -10, errmsg: 'capacity limit' },
    });
    await assert.rejects(
      provider.list(),
      (error) => error.code === ERROR_CODES.QUOTA_EXCEEDED && error.retryable === false,
    );
    assert.equal(
      mock.state.calls.filter((call) => call.path === '/rest/2.0/xpan/file').length,
      1,
    );
  });
});

test('令牌失效（errno 110）立即失败，不重试', async () => {
  await withLab(async ({ mock, provider }) => {
    await authorize(provider);
    mock.state.invalidToken = true;
    const before = mock.state.calls.filter((call) => call.path === '/rest/2.0/xpan/file').length;
    await assert.rejects(
      provider.list(),
      (error) => error.code === ERROR_CODES.NOT_AUTHORIZED,
    );
    const after = mock.state.calls.filter((call) => call.path === '/rest/2.0/xpan/file').length;
    assert.equal(after - before, 1);
  });
});

test('OAuth invalid_grant 映射为未授权', async () => {
  await withLab(async ({ mock, provider }) => {
    await provider.configure({
      appKey: 'key',
      secretKey: 'secret',
      redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
      rootPath: '/apps/demo',
    });
    const auth = await provider.beginAuth();
    mock.state.oauthError = true;
    await assert.rejects(
      provider.completeAuth('expired-code', auth.state),
      (error) => error.code === ERROR_CODES.NOT_AUTHORIZED,
    );
  });
});

test('网络错误按配置重试，最终返回 BAIDU_NETWORK', async () => {
  await withLab(async ({ store, mock }) => {
    await store.save({
      appKey: 'key',
      secretKey: 'secret',
      redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
      rootPath: '/apps/demo',
      token: {
        access_token: 'access-valid',
        refresh_token: 'r',
        expires_at: Date.now() + 3600_000,
        authorized_paths: ['/apps/demo'],
      },
    });
    let attempts = 0;
    const provider = new BaiduProvider({
      store,
      endpoints: { oauth: mock.origin, pan: mock.origin, pcs: mock.origin },
      fetchImpl: async () => {
        attempts += 1;
        throw new Error('offline');
      },
      retry: RETRY,
      minIntervalMs: 0,
    });
    await assert.rejects(
      provider.list(),
      (error) => error.code === ERROR_CODES.NETWORK && error.retryable === true,
    );
    assert.equal(attempts, RETRY.attempts);
  });
});

test('共享连接并发刷新只消费一次 refresh_token', async () => {
  await withLab(async ({ mock, store, provider }) => {
    await authorize(provider);
    const raw = JSON.parse(await readFile(store.file, 'utf8'));
    raw.token.expires_at = Date.now() - 1000;
    await store.save(raw);
    const first = makeProvider(store, mock, { refreshKey: 'shared-connection' });
    const second = makeProvider(store, mock, { refreshKey: 'shared-connection' });
    await Promise.all([first.quota(), second.quota()]);
    const refreshCalls = mock.state.calls.filter(
      (call) => call.path === '/xpan/oauth/get' && call.query.method === 'refresh_token',
    );
    assert.equal(refreshCalls.length, 1);
    const refreshed = JSON.parse(await readFile(store.file, 'utf8'));
    assert.equal(refreshed.token.refresh_token, 'refresh-2');
  });
});

test('BaiduError 可序列化且包含稳定错误码', () => {
  const error = new BaiduError(ERROR_CODES.VERIFY_FAILED, 'mismatch', {
    details: { checks: { md5: false } },
  });
  assert.equal(error.toJSON().code, ERROR_CODES.VERIFY_FAILED);
  assert.equal(error.toJSON().details.checks.md5, false);
});
