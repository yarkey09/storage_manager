import { BaiduError, ERROR_CODES, mapApiError } from './errors.js';

const DEFAULT_RETRY = { attempts: 3, baseDelayMs: 250, maxDelayMs: 4000 };

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 统一处理：全局限速、指数退避 + 抖动、错误映射、access_token 注入。
 * 不记录 URL 或响应原文到日志，避免 access_token / client_secret 泄漏。
 */
export class HttpClient {
  constructor({
    fetchImpl = fetch,
    retry = {},
    sleep = defaultSleep,
    random = Math.random,
    minIntervalMs = 120,
    userAgent = 'pan.baidu.com',
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.retry = { ...DEFAULT_RETRY, ...retry };
    this.sleep = sleep;
    this.random = random;
    this.minIntervalMs = minIntervalMs;
    this.userAgent = userAgent;
    this.lastRequestAt = 0;
  }

  #url(url, query, authToken) {
    const target = url instanceof URL ? new URL(url) : new URL(String(url));
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null) target.searchParams.set(key, String(value));
    }
    if (authToken) target.searchParams.set('access_token', authToken);
    return target;
  }

  async #waitTurn() {
    if (!this.minIntervalMs) return;
    const elapsed = Date.now() - this.lastRequestAt;
    const wait = this.minIntervalMs - elapsed;
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  async #backoff(attempt, error) {
    if (attempt >= this.retry.attempts) return false;
    const base = error.code === ERROR_CODES.RATE_LIMITED
      ? this.retry.baseDelayMs * 2
      : this.retry.baseDelayMs;
    const delay = Math.min(this.retry.maxDelayMs, base * 2 ** (attempt - 1));
    await this.sleep(Math.max(1, Math.round(delay * (0.5 + this.random() * 0.5))));
    return true;
  }

  async request(url, {
    method = 'GET',
    query = {},
    headers = {},
    body = null,
    authToken = null,
    retry = true,
    signal,
  } = {}) {
    const target = this.#url(url, query, authToken);
    const requestHeaders = { 'User-Agent': this.userAgent, ...headers };

    for (let attempt = 1; attempt <= this.retry.attempts; attempt += 1) {
      await this.#waitTurn();
      let response;
      try {
        response = await this.fetchImpl(target, { method, headers: requestHeaders, body, signal });
      } catch (cause) {
        if (signal?.aborted) throw cause;
        const error = new BaiduError(ERROR_CODES.NETWORK, '网络不可用，任务保留', {
          retryable: true,
          cause,
        });
        if (retry && (await this.#backoff(attempt, error))) continue;
        throw error;
      }

      const text = await response.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (cause) {
          throw new BaiduError(ERROR_CODES.BAD_RESPONSE, `百度 API 返回了非 JSON 响应（HTTP ${response.status}）`, {
            status: response.status,
            cause,
          });
        }
      }

      const apiError =
        data?.errno !== undefined
          ? Number(data.errno) !== 0
          : Boolean(data?.error || data?.error_code);
      if (!response.ok || apiError) {
        const error = mapApiError(data, { httpStatus: response.status });
        if (retry && error.retryable && (await this.#backoff(attempt, error))) continue;
        throw error;
      }
      return data;
    }
    throw new BaiduError(ERROR_CODES.NETWORK, '网络不可用，任务保留', { retryable: true });
  }

  /** 下载等二进制响应：错误同样映射，但不读取成功响应体。 */
  async requestRaw(url, { query = {}, headers = {}, authToken = null, signal } = {}) {
    const target = this.#url(url, query, authToken);
    const requestHeaders = { 'User-Agent': this.userAgent, ...headers };

    for (let attempt = 1; attempt <= this.retry.attempts; attempt += 1) {
      await this.#waitTurn();
      let response;
      try {
        response = await this.fetchImpl(target, { method: 'GET', headers: requestHeaders, redirect: 'follow', signal });
      } catch (cause) {
        if (signal?.aborted) throw cause;
        const error = new BaiduError(ERROR_CODES.NETWORK, '网络不可用，任务保留', {
          retryable: true,
          cause,
        });
        if (await this.#backoff(attempt, error)) continue;
        throw error;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          // 非 JSON 错误体按 HTTP 状态映射。
        }
        const error = mapApiError(data, { httpStatus: response.status });
        if (error.retryable && (await this.#backoff(attempt, error))) continue;
        throw error;
      }
      return response;
    }
    throw new BaiduError(ERROR_CODES.NETWORK, '网络不可用，任务保留', { retryable: true });
  }
}
