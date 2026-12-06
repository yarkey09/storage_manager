import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EDGE_POLICY,
  GRAPH_ERROR_CODES,
  NodeGraph,
} from '../index.js';

function graphWithNodes() {
  const graph = new NodeGraph();
  graph.addNode({ id: 'inbox', type: 'folder', name: 'Inbox', role: 'source' });
  graph.addNode({ id: 'library', type: 'folder', name: 'Library', role: 'both' });
  graph.addNode({ id: 'cloud', type: 'baidu', name: 'Baidu', role: 'sink' });
  return graph;
}

test('graph supports access types and node CRUD', () => {
  const graph = new NodeGraph();
  assert.deepEqual(graph.allowedTypes(), ['baidu', 'folder', 'photos']);
  assert.deepEqual(
    graph.addNode({ id: 'photos', type: 'folder', name: 'Photos' }),
    {
      id: 'photos',
      type: 'folder',
      name: 'Photos',
      role: 'both',
      enabled: true,
      metadata: {},
    },
  );
  assert.equal(graph.updateNode('photos', { name: 'Photo Library' }).name, 'Photo Library');
  assert.equal(graph.revision, 2);
  assert.throws(
    () => graph.addNode({ id: 'drive', type: 'removable', name: 'Drive' }),
    (error) => error.code === GRAPH_ERROR_CODES.INVALID_NODE,
  );
});

test('edge uses append-only safe policy', () => {
  const graph = graphWithNodes();
  const edge = graph.addEdge({ sourceId: 'inbox', targetId: 'library' });
  assert.equal(edge.id, 'inbox->library');
  assert.deepEqual(edge.policy, DEFAULT_EDGE_POLICY);
  assert.throws(
    () => graph.addEdge({
      id: 'unsafe',
      sourceId: 'library',
      targetId: 'cloud',
      policy: { overwrite: true },
    }),
    (error) => error.code === GRAPH_ERROR_CODES.INVALID_EDGE,
  );
});

test('graph rejects missing endpoints, self loops and duplicate pairs', () => {
  const graph = graphWithNodes();
  assert.throws(
    () => graph.addEdge({ sourceId: 'missing', targetId: 'cloud' }),
    (error) => error.code === GRAPH_ERROR_CODES.NODE_NOT_FOUND,
  );
  assert.throws(
    () => graph.addEdge({ sourceId: 'library', targetId: 'library' }),
    (error) => error.code === GRAPH_ERROR_CODES.INVALID_EDGE,
  );
  graph.addEdge({ id: 'archive', sourceId: 'inbox', targetId: 'library' });
  assert.throws(
    () => graph.addEdge({ id: 'duplicate', sourceId: 'inbox', targetId: 'library' }),
    (error) => error.code === GRAPH_ERROR_CODES.EDGE_EXISTS,
  );
});

test('node roles constrain edge direction and role updates', () => {
  const graph = graphWithNodes();
  assert.throws(
    () => graph.addEdge({ sourceId: 'cloud', targetId: 'library' }),
    (error) => error.code === GRAPH_ERROR_CODES.ROLE_MISMATCH,
  );
  assert.throws(
    () => graph.addEdge({ sourceId: 'library', targetId: 'inbox' }),
    (error) => error.code === GRAPH_ERROR_CODES.ROLE_MISMATCH,
  );
  graph.addEdge({ sourceId: 'inbox', targetId: 'library' });
  assert.throws(
    () => graph.updateNode('library', { role: 'source' }),
    (error) => error.code === GRAPH_ERROR_CODES.ROLE_MISMATCH,
  );
});

test('graph rejects enabled cycles', () => {
  const graph = new NodeGraph();
  for (const nodeId of ['a', 'b', 'c']) {
    graph.addNode({ id: nodeId, type: 'folder', name: nodeId });
  }
  graph.addEdge({ sourceId: 'a', targetId: 'b' });
  graph.addEdge({ sourceId: 'b', targetId: 'c' });
  assert.throws(
    () => graph.addEdge({ sourceId: 'c', targetId: 'a' }),
    (error) => error.code === GRAPH_ERROR_CODES.CYCLE_DETECTED,
  );
});

test('topology, reachability and adjacency ignore disabled edges', () => {
  const graph = graphWithNodes();
  graph.addEdge({ sourceId: 'inbox', targetId: 'library' });
  graph.addEdge({ sourceId: 'library', targetId: 'cloud', enabled: false });
  assert.deepEqual(graph.reachableFrom('inbox'), ['library']);
  assert.deepEqual(graph.outgoing('library').map((edge) => edge.targetId), ['cloud']);
  assert.deepEqual(graph.incoming('cloud').map((edge) => edge.sourceId), ['library']);
  assert.deepEqual(graph.topologicalOrder(), ['cloud', 'inbox', 'library']);
  graph.updateEdge('library->cloud', { enabled: true });
  assert.deepEqual(graph.reachableFrom('inbox'), ['cloud', 'library']);
  assert.deepEqual(graph.topologicalOrder(), ['inbox', 'library', 'cloud']);
});

test('connected nodes require explicit cascade removal', () => {
  const graph = graphWithNodes();
  graph.addEdge({ sourceId: 'inbox', targetId: 'library' });
  graph.addEdge({ sourceId: 'library', targetId: 'cloud' });
  assert.throws(
    () => graph.removeNode('library'),
    (error) => error.code === GRAPH_ERROR_CODES.NODE_IN_USE,
  );
  const result = graph.removeNode('library', { cascade: true });
  assert.deepEqual(result.removedEdgeIds, ['inbox->library', 'library->cloud']);
  assert.deepEqual(graph.listEdges(), []);
});

test('snapshot restores graph state and revision', () => {
  const graph = graphWithNodes();
  graph.addEdge({
    id: 'to-library',
    sourceId: 'inbox',
    targetId: 'library',
    metadata: { label: '自动归档' },
  });
  const snapshot = graph.snapshot();
  const restored = NodeGraph.from(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(restored.snapshot(), snapshot);
  assert.equal(restored.getEdge('to-library').metadata.label, '自动归档');
});
