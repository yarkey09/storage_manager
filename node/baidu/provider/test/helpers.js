import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaiduProvider, ConfigStore } from '../index.js';
import { startMockBaidu } from './mock-baidu.js';

export const RETRY = { attempts: 3, baseDelayMs: 1, maxDelayMs: 5 };

export function md5(buffer) {
  return createHash('md5').update(buffer).digest('hex');
}

export async function withLab(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'cubby-baidu-test-'));
  const mock = await startMockBaidu();
  const store = new ConfigStore({ file: join(dir, '.data', 'baidu.json') });
  const provider = new BaiduProvider({
    store,
    endpoints: { oauth: mock.origin, pan: mock.origin, pcs: mock.origin },
    retry: RETRY,
    minIntervalMs: 0,
    chunkSize: 1024 * 1024,
  });
  try {
    return await fn({ dir, mock, store, provider });
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function configure(provider) {
  await provider.configure({
    appKey: 'test-app-key',
    secretKey: 'test-secret',
    redirectUri: 'http://127.0.0.1:4190/api/baidu/oauth/callback',
    rootPath: '/apps/demo',
  });
}

export async function authorize(provider) {
  await configure(provider);
  const auth = await provider.beginAuth();
  await provider.completeAuth('code-123', auth.state);
}

export function makeProvider(store, mock, options = {}) {
  return new BaiduProvider({
    store,
    endpoints: { oauth: mock.origin, pan: mock.origin, pcs: mock.origin },
    retry: RETRY,
    minIntervalMs: 0,
    chunkSize: 1024 * 1024,
    ...options,
  });
}
