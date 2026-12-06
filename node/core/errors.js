export const IO_NODE_ERROR_CODES = Object.freeze({
  INVALID_CONFIG: 'IO_NODE_INVALID_CONFIG',
  INVALID_PATH: 'IO_NODE_INVALID_PATH',
  PATH_OUTSIDE_ROOT: 'IO_NODE_PATH_OUTSIDE_ROOT',
  NOT_FOUND: 'IO_NODE_NOT_FOUND',
  NOT_READY: 'IO_NODE_NOT_READY',
  NOT_SUPPORTED: 'IO_NODE_NOT_SUPPORTED',
  TYPE_EXISTS: 'IO_NODE_TYPE_EXISTS',
  TYPE_NOT_FOUND: 'IO_NODE_TYPE_NOT_FOUND',
  IO_FAILED: 'IO_NODE_IO_FAILED',
});

export class IoNodeError extends Error {
  constructor(code, message, { nodeId = null, operation = null, details = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'IoNodeError';
    this.code = code;
    this.nodeId = nodeId;
    this.operation = operation;
    this.details = details;
  }
}

export function nodeError(code, message, options) {
  return new IoNodeError(code, message, options);
}
