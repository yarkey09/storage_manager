import { GRAPH_ERROR_CODES, graphError } from '../core/errors.js';

export const NODE_ROLES = Object.freeze(['source', 'sink', 'both']);
export const DEFAULT_NODE_TYPES = Object.freeze(['folder', 'baidu', 'photos']);
export const DEFAULT_EDGE_POLICY = Object.freeze({
  mode: 'append',
  duplicate: 'skip',
  conflict: 'fail',
  overwrite: false,
  delete: false,
});

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EDGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:>-]{0,255}$/;
const DUPLICATE_ACTIONS = new Set(['skip', 'fail']);
const CONFLICT_ACTIONS = new Set(['fail', 'rename']);

function text(value, field, code) {
  const result = String(value ?? '').trim();
  if (!result) throw graphError(code, `${field} 不能为空`, { field });
  return result;
}

function id(value, field, code) {
  const result = text(value, field, code);
  if (!ID_PATTERN.test(result)) {
    throw graphError(code, `${field} 格式无效`, { field, value: result });
  }
  return result;
}

function edgeId(value) {
  const result = text(value, '连线 ID', GRAPH_ERROR_CODES.INVALID_EDGE);
  if (!EDGE_ID_PATTERN.test(result)) {
    throw graphError(GRAPH_ERROR_CODES.INVALID_EDGE, '连线 ID 格式无效', {
      field: '连线 ID',
      value: result,
    });
  }
  return result;
}

function clone(value) {
  return structuredClone(value);
}

function normalizeNode(input, allowedTypes) {
  const nodeId = id(input?.id, '节点 ID', GRAPH_ERROR_CODES.INVALID_NODE);
  const type = text(input?.type, '节点类型', GRAPH_ERROR_CODES.INVALID_NODE);
  const name = text(input?.name, '节点名称', GRAPH_ERROR_CODES.INVALID_NODE);
  const role = input?.role || (type === 'photos' ? 'source' : 'both');
  if (!allowedTypes.has(type)) {
    throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, `不支持的节点类型：${type}`, {
      nodeId,
      type,
      allowedTypes: [...allowedTypes].sort(),
    });
  }
  if (!NODE_ROLES.includes(role)) {
    throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, `无效节点角色：${role}`, {
      nodeId,
      role,
      allowedRoles: NODE_ROLES,
    });
  }
  if (type === 'photos' && role !== 'source') {
    throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '系统图库是只读节点，只能作为来源');
  }
  return {
    id: nodeId,
    type,
    name,
    role,
    enabled: input?.enabled !== false,
    metadata: clone(input?.metadata || {}),
  };
}

function normalizePolicy(input = {}) {
  const policy = { ...DEFAULT_EDGE_POLICY, ...input };
  if (policy.mode !== 'append') {
    throw graphError(GRAPH_ERROR_CODES.INVALID_EDGE, '当前仅支持 append 同步模式', {
      mode: policy.mode,
    });
  }
  if (!DUPLICATE_ACTIONS.has(policy.duplicate)) {
    throw graphError(GRAPH_ERROR_CODES.INVALID_EDGE, '无效的重复文件策略', {
      duplicate: policy.duplicate,
    });
  }
  if (!CONFLICT_ACTIONS.has(policy.conflict)) {
    throw graphError(GRAPH_ERROR_CODES.INVALID_EDGE, '无效的冲突策略', {
      conflict: policy.conflict,
    });
  }
  if (policy.overwrite !== false || policy.delete !== false) {
    throw graphError(
      GRAPH_ERROR_CODES.INVALID_EDGE,
      '节点图禁止覆盖和删除传播',
      { overwrite: policy.overwrite, delete: policy.delete },
    );
  }
  return policy;
}

function edgeKey(sourceId, targetId) {
  return `${sourceId}\0${targetId}`;
}

export class NodeGraph {
  #nodes = new Map();
  #edges = new Map();
  #edgePairs = new Map();
  #allowedTypes;
  #allowCycles;
  #revision = 0;

  constructor({ allowedTypes = DEFAULT_NODE_TYPES, allowCycles = false } = {}) {
    this.#allowedTypes = new Set(allowedTypes.map((value) => String(value).trim()).filter(Boolean));
    if (!this.#allowedTypes.size) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_NODE, '至少需要一个节点类型');
    }
    this.#allowCycles = Boolean(allowCycles);
  }

  get revision() {
    return this.#revision;
  }

  allowedTypes() {
    return [...this.#allowedTypes].sort();
  }

  addNode(input) {
    const node = normalizeNode(input, this.#allowedTypes);
    if (this.#nodes.has(node.id)) {
      throw graphError(GRAPH_ERROR_CODES.NODE_EXISTS, `节点已存在：${node.id}`, {
        nodeId: node.id,
      });
    }
    this.#nodes.set(node.id, node);
    this.#revision += 1;
    return clone(node);
  }

  getNode(nodeId) {
    return clone(this.#requireNode(nodeId));
  }

  listNodes() {
    return [...this.#nodes.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  updateNode(nodeId, patch) {
    const current = this.#requireNode(nodeId);
    const next = normalizeNode({ ...current, ...patch }, this.#allowedTypes);
    this.#assertNodeRole({ ...next, id: current.id });
    if (next.id !== current.id) {
      if (this.#nodes.has(next.id)) {
        throw graphError(GRAPH_ERROR_CODES.NODE_EXISTS, `节点 ID 已被使用：${next.id}`);
      }
      this.#nodes.delete(current.id);
      for (const edge of this.#edges.values()) {
        if (edge.sourceId !== current.id && edge.targetId !== current.id) continue;
        this.#edgePairs.delete(edgeKey(edge.sourceId, edge.targetId));
        if (edge.sourceId === current.id) edge.sourceId = next.id;
        if (edge.targetId === current.id) edge.targetId = next.id;
        this.#edgePairs.set(edgeKey(edge.sourceId, edge.targetId), edge.id);
      }
    }
    this.#nodes.set(next.id, next);
    this.#revision += 1;
    return clone(next);
  }

  removeNode(nodeId, { cascade = false } = {}) {
    const node = this.#requireNode(nodeId);
    const connected = this.listEdges().filter(
      (edge) => edge.sourceId === node.id || edge.targetId === node.id,
    );
    if (connected.length && !cascade) {
      throw graphError(GRAPH_ERROR_CODES.NODE_IN_USE, `节点仍有 ${connected.length} 条连线`, {
        nodeId: node.id,
        edgeIds: connected.map((edge) => edge.id),
      });
    }
    for (const edge of connected) this.#deleteEdge(edge.id);
    this.#nodes.delete(node.id);
    this.#revision += 1;
    return { node: clone(node), removedEdgeIds: connected.map((edge) => edge.id) };
  }

  addEdge(input) {
    const edge = this.#normalizeEdge(input);
    if (this.#edges.has(edge.id)) {
      throw graphError(GRAPH_ERROR_CODES.EDGE_EXISTS, `连线 ID 已存在：${edge.id}`, {
        edgeId: edge.id,
      });
    }
    const pair = edgeKey(edge.sourceId, edge.targetId);
    if (this.#edgePairs.has(pair)) {
      throw graphError(GRAPH_ERROR_CODES.EDGE_EXISTS, '相同方向的节点连线已存在', {
        edgeId: this.#edgePairs.get(pair),
        sourceId: edge.sourceId,
        targetId: edge.targetId,
      });
    }
    this.#assertNoCycle(edge);
    this.#edges.set(edge.id, edge);
    this.#edgePairs.set(pair, edge.id);
    this.#revision += 1;
    return clone(edge);
  }

  getEdge(edgeId) {
    return clone(this.#requireEdge(edgeId));
  }

  listEdges() {
    return [...this.#edges.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  updateEdge(edgeId, patch) {
    const current = this.#requireEdge(edgeId);
    const next = this.#normalizeEdge({ ...current, ...patch, id: current.id });
    const nextPair = edgeKey(next.sourceId, next.targetId);
    const pairOwner = this.#edgePairs.get(nextPair);
    if (pairOwner && pairOwner !== current.id) {
      throw graphError(GRAPH_ERROR_CODES.EDGE_EXISTS, '相同方向的节点连线已存在', {
        edgeId: pairOwner,
        sourceId: next.sourceId,
        targetId: next.targetId,
      });
    }
    this.#assertNoCycle(next, current.id);
    this.#edgePairs.delete(edgeKey(current.sourceId, current.targetId));
    this.#edges.set(current.id, next);
    this.#edgePairs.set(nextPair, current.id);
    this.#revision += 1;
    return clone(next);
  }

  removeEdge(edgeId) {
    const edge = this.#requireEdge(edgeId);
    this.#deleteEdge(edge.id);
    this.#revision += 1;
    return clone(edge);
  }

  incoming(nodeId) {
    const node = this.#requireNode(nodeId);
    return this.listEdges().filter((edge) => edge.targetId === node.id);
  }

  outgoing(nodeId) {
    const node = this.#requireNode(nodeId);
    return this.listEdges().filter((edge) => edge.sourceId === node.id);
  }

  reachableFrom(nodeId) {
    const start = this.#requireNode(nodeId);
    const visited = new Set();
    const queue = [start.id];
    while (queue.length) {
      const current = queue.shift();
      for (const edge of this.#edges.values()) {
        if (!edge.enabled || edge.sourceId !== current || visited.has(edge.targetId)) continue;
        visited.add(edge.targetId);
        queue.push(edge.targetId);
      }
    }
    visited.delete(start.id);
    return [...visited].sort();
  }

  topologicalOrder() {
    const indegree = new Map([...this.#nodes.keys()].map((nodeId) => [nodeId, 0]));
    for (const edge of this.#edges.values()) {
      if (edge.enabled) indegree.set(edge.targetId, indegree.get(edge.targetId) + 1);
    }
    const queue = [...indegree.entries()]
      .filter(([, count]) => count === 0)
      .map(([nodeId]) => nodeId)
      .sort();
    const result = [];
    while (queue.length) {
      const nodeId = queue.shift();
      result.push(nodeId);
      for (const edge of this.#edges.values()) {
        if (!edge.enabled || edge.sourceId !== nodeId) continue;
        const next = indegree.get(edge.targetId) - 1;
        indegree.set(edge.targetId, next);
        if (next === 0) {
          queue.push(edge.targetId);
          queue.sort();
        }
      }
    }
    if (result.length !== this.#nodes.size) {
      throw graphError(GRAPH_ERROR_CODES.CYCLE_DETECTED, '节点图包含有向环，无法拓扑排序');
    }
    return result;
  }

  snapshot() {
    return {
      revision: this.#revision,
      allowedTypes: this.allowedTypes(),
      allowCycles: this.#allowCycles,
      nodes: this.listNodes(),
      edges: this.listEdges(),
    };
  }

  static from(snapshot) {
    const graph = new NodeGraph({
      allowedTypes: snapshot?.allowedTypes || DEFAULT_NODE_TYPES,
      allowCycles: snapshot?.allowCycles,
    });
    for (const node of snapshot?.nodes || []) graph.addNode(node);
    for (const edge of snapshot?.edges || []) graph.addEdge(edge);
    graph.#revision = Number.isSafeInteger(snapshot?.revision)
      ? snapshot.revision
      : graph.#revision;
    return graph;
  }

  #normalizeEdge(input) {
    const sourceId = id(input?.sourceId, '源节点 ID', GRAPH_ERROR_CODES.INVALID_EDGE);
    const targetId = id(input?.targetId, '目标节点 ID', GRAPH_ERROR_CODES.INVALID_EDGE);
    if (sourceId === targetId) {
      throw graphError(GRAPH_ERROR_CODES.INVALID_EDGE, '不允许节点连接到自身', { sourceId });
    }
    const source = this.#requireNode(sourceId);
    const target = this.#requireNode(targetId);
    if (source.role === 'sink') {
      throw graphError(GRAPH_ERROR_CODES.ROLE_MISMATCH, '输出节点不能作为连线源', {
        nodeId: source.id,
        role: source.role,
      });
    }
    if (target.role === 'source') {
      throw graphError(GRAPH_ERROR_CODES.ROLE_MISMATCH, '输入节点不能作为连线目标', {
        nodeId: target.id,
        role: target.role,
      });
    }
    return {
      id: edgeId(input?.id || `${sourceId}->${targetId}`),
      sourceId,
      targetId,
      enabled: input?.enabled !== false,
      policy: normalizePolicy(input?.policy),
      metadata: clone(input?.metadata || {}),
    };
  }

  #assertNodeRole(node) {
    if (node.role === 'sink' && this.outgoing(node.id).length) {
      throw graphError(GRAPH_ERROR_CODES.ROLE_MISMATCH, '存在出向连线的节点不能改为输出节点', {
        nodeId: node.id,
      });
    }
    if (node.role === 'source' && this.incoming(node.id).length) {
      throw graphError(GRAPH_ERROR_CODES.ROLE_MISMATCH, '存在入向连线的节点不能改为输入节点', {
        nodeId: node.id,
      });
    }
  }

  #assertNoCycle(candidate, ignoredEdgeId = null) {
    if (this.#allowCycles || !candidate.enabled) return;
    const visited = new Set();
    const queue = [candidate.targetId];
    while (queue.length) {
      const current = queue.shift();
      if (current === candidate.sourceId) {
        throw graphError(GRAPH_ERROR_CODES.CYCLE_DETECTED, '连线会形成有向环', {
          edgeId: candidate.id,
          sourceId: candidate.sourceId,
          targetId: candidate.targetId,
        });
      }
      if (visited.has(current)) continue;
      visited.add(current);
      for (const edge of this.#edges.values()) {
        if (
          edge.id !== ignoredEdgeId
          && edge.enabled
          && edge.sourceId === current
        ) queue.push(edge.targetId);
      }
    }
  }

  #requireNode(nodeId) {
    const key = String(nodeId ?? '').trim();
    const node = this.#nodes.get(key);
    if (!node) {
      throw graphError(GRAPH_ERROR_CODES.NODE_NOT_FOUND, `节点不存在：${key || '(empty)'}`, {
        nodeId: key,
      });
    }
    return node;
  }

  #requireEdge(edgeId) {
    const key = String(edgeId ?? '').trim();
    const edge = this.#edges.get(key);
    if (!edge) {
      throw graphError(GRAPH_ERROR_CODES.EDGE_NOT_FOUND, `连线不存在：${key || '(empty)'}`, {
        edgeId: key,
      });
    }
    return edge;
  }

  #deleteEdge(edgeId) {
    const edge = this.#edges.get(edgeId);
    if (!edge) return;
    this.#edges.delete(edgeId);
    this.#edgePairs.delete(edgeKey(edge.sourceId, edge.targetId));
  }
}
