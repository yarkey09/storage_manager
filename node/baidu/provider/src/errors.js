/**
 * 百度网盘验证模块的错误模型。
 * 应用错误码与技术方案 8.1.2「错误码映射」保持一致，便于未来 Rust provider 对齐。
 */

export const ERROR_CODES = Object.freeze({
  NOT_CONFIGURED: 'BAIDU_NOT_CONFIGURED',
  NOT_AUTHORIZED: 'BAIDU_NOT_AUTHORIZED',
  CONFIG_READ_ONLY: 'BAIDU_CONFIG_READ_ONLY',
  INVALID_CONFIG: 'BAIDU_INVALID_CONFIG',
  INVALID_AUTH_CODE: 'BAIDU_INVALID_AUTH_CODE',
  PATH_OUTSIDE_APP: 'BAIDU_PATH_OUTSIDE_APP',
  INVALID_PATH: 'BAIDU_INVALID_PATH',
  INVALID_NAME: 'BAIDU_INVALID_NAME',
  QUOTA_EXCEEDED: 'BAIDU_QUOTA_EXCEEDED',
  RATE_LIMITED: 'BAIDU_RATE_LIMITED',
  VERIFY_FAILED: 'BAIDU_VERIFY_FAILED',
  NETWORK: 'BAIDU_NETWORK',
  API_ERROR: 'BAIDU_API_ERROR',
  BAD_RESPONSE: 'BAIDU_BAD_RESPONSE',
  FILE_EXISTS: 'BAIDU_FILE_EXISTS',
  NOT_FOUND: 'BAIDU_NOT_FOUND',
  FORBIDDEN: 'BAIDU_FORBIDDEN',
  INVALID_LOCAL_FILE: 'BAIDU_INVALID_LOCAL_FILE',
  UPLOAD_FAILED: 'BAIDU_UPLOAD_FAILED',
  DOWNLOAD_FAILED: 'BAIDU_DOWNLOAD_FAILED',
  NO_UPLOAD_SERVER: 'BAIDU_NO_UPLOAD_SERVER',
  CONFIG_IO: 'BAIDU_CONFIG_IO',
});

const USER_MESSAGES = {
  [ERROR_CODES.NOT_CONFIGURED]: '请先填写开放平台应用信息',
  [ERROR_CODES.NOT_AUTHORIZED]: '请重新连接百度网盘',
  [ERROR_CODES.PATH_OUTSIDE_APP]: '只能访问已授权目录',
  [ERROR_CODES.QUOTA_EXCEEDED]: '网盘空间不足，补备已暂停',
  [ERROR_CODES.RATE_LIMITED]: '已自动降速，稍后重试',
  [ERROR_CODES.VERIFY_FAILED]: '远端副本不一致，已保留本地主库',
  [ERROR_CODES.NETWORK]: '网络不可用，任务保留',
};

export class BaiduError extends Error {
  constructor(code, message, { status = null, retryable = false, details = null, cause } = {}) {
    super(message || USER_MESSAGES[code] || code, cause ? { cause } : undefined);
    this.name = 'BaiduError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

/** 把百度业务 errno / HTTP 错误映射为稳定应用错误码。 */
export function mapApiError(data, { httpStatus = 502 } = {}) {
  const errno = Number(data?.errno ?? data?.error_code);
  const apiMessage = data?.errmsg || data?.error_msg || data?.error_description || data?.error;
  const details = { httpStatus, errno: Number.isFinite(errno) ? errno : null, apiMessage: apiMessage || null, data };
  const suffix = apiMessage ? `：${apiMessage}` : '';

  if ([110, 111, -6].includes(errno) || data?.error === 'invalid_grant' || data?.error === 'invalid_token') {
    return new BaiduError(ERROR_CODES.NOT_AUTHORIZED, `${USER_MESSAGES[ERROR_CODES.NOT_AUTHORIZED]}（${apiMessage || errno}）`, {
      status: httpStatus,
      details,
    });
  }
  if (errno === -7) {
    return new BaiduError(ERROR_CODES.FORBIDDEN, `文件或目录无权访问${suffix}`, { status: httpStatus, details });
  }
  if (errno === -8) {
    return new BaiduError(ERROR_CODES.FILE_EXISTS, `文件或目录已存在${suffix}`, { status: httpStatus, details });
  }
  if (errno === -9) {
    return new BaiduError(ERROR_CODES.NOT_FOUND, `文件或目录不存在${suffix}`, { status: httpStatus, details });
  }
  if (errno === -10) {
    return new BaiduError(ERROR_CODES.QUOTA_EXCEEDED, USER_MESSAGES[ERROR_CODES.QUOTA_EXCEEDED], {
      status: httpStatus,
      details,
    });
  }
  const rateLimited = httpStatus === 429 || [31034, 31066].includes(errno);
  if (rateLimited) {
    return new BaiduError(ERROR_CODES.RATE_LIMITED, USER_MESSAGES[ERROR_CODES.RATE_LIMITED], {
      status: httpStatus,
      retryable: true,
      details,
    });
  }
  const serverError = httpStatus >= 500;
  return new BaiduError(
    ERROR_CODES.API_ERROR,
    `百度 API 返回错误 ${Number.isFinite(errno) ? errno : `HTTP ${httpStatus}`}${suffix}`,
    { status: httpStatus, retryable: serverError, details },
  );
}
