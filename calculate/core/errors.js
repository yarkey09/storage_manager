export const GRAPH_ERROR_CODES = Object.freeze({
  INVALID_NODE: 'GRAPH_INVALID_NODE',
  INVALID_EDGE: 'GRAPH_INVALID_EDGE',
  NODE_EXISTS: 'GRAPH_NODE_EXISTS',
  NODE_NOT_FOUND: 'GRAPH_NODE_NOT_FOUND',
  NODE_IN_USE: 'GRAPH_NODE_IN_USE',
  EDGE_EXISTS: 'GRAPH_EDGE_EXISTS',
  EDGE_NOT_FOUND: 'GRAPH_EDGE_NOT_FOUND',
  ROLE_MISMATCH: 'GRAPH_ROLE_MISMATCH',
  CYCLE_DETECTED: 'GRAPH_CYCLE_DETECTED',
  INVALID_MEDIA_TAG: 'INVALID_MEDIA_TAG',
  MEDIA_TAG_EXISTS: 'MEDIA_TAG_EXISTS',
  MEDIA_TAG_NOT_FOUND: 'MEDIA_TAG_NOT_FOUND',
});

export class GraphError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'GraphError';
    this.code = code;
    this.details = details;
  }
}

export function graphError(code, message, details) {
  return new GraphError(code, message, details);
}
