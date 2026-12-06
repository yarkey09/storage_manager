import { chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GRAPH_ERROR_CODES, graphError } from '../core/errors.js';

function json(value, fallback = {}) {
  if (value == null || value === '') return structuredClone(fallback);
  return JSON.parse(value);
}

function now() {
  return new Date().toISOString();
}

function indexedFileStats(db, nodeId) {
  if (!db.prepare('SELECT 1 FROM node_databases WHERE node_id = ?').get(nodeId)) return null;
  return db.prepare(`
    SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
    FROM files WHERE node_id = ? AND kind = 'file'
  `).get(nodeId);
}

async function restrictPermissions(path, mode) {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EINVAL'].includes(error.code)) throw error;
  }
}

function rowToFile(row) {
  return {
    id: row.id,
    nodeId: row.node_id,
    path: row.path,
    name: row.name,
    kind: row.kind,
    size: row.size,
    modifiedAt: row.modified_at,
    md5: row.md5,
    contentHash: row.content_hash,
    mediaType: row.media_type,
    metadata: json(row.metadata_json),
    indexedAt: row.indexed_at,
  };
}

function publicBaiduConnection(row) {
  const config = json(row.config_json);
  const token = config.token || null;
  const pending = config.pendingAuth || null;
  const expired = Boolean(token?.expires_at && token.expires_at <= Date.now());
  return {
    id: row.id,
    name: row.name,
    state: pending?.error ? 'error'
      : pending?.state ? 'authorizing'
        : token?.access_token ? (expired ? 'expired' : 'authorized')
          : 'configured',
    appKeyHint: config.appKey ? `••••${config.appKey.slice(-4)}` : '',
    redirectUri: config.redirectUri || '',
    scope: token?.scope || '',
    authorizedPaths: Array.isArray(token?.authorized_paths) ? token.authorized_paths : [],
    tokenExpiresAt: token?.expires_at || null,
    hasRefreshToken: Boolean(token?.refresh_token),
    requiresNewAuthorization: Boolean(config.migration?.requiresDirectoryAuthorization),
    authError: pending?.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CalculateRepository {
  static readStoredNodeId(file) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT value FROM state_meta WHERE key = 'node_id'").get()?.value ?? null;
    } finally {
      db.close();
    }
  }

  static readIndexedFileStats(file, nodeId) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return indexedFileStats(db, nodeId);
    } finally {
      db.close();
    }
  }

  static async open(file) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await restrictPermissions(dirname(file), 0o700);
    const repository = new CalculateRepository(file);
    try {
      await restrictPermissions(file, 0o600);
    } catch (error) {
      repository.close();
      throw error;
    }
    return repository;
  }

  constructor(file) {
    this.file = file;
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.#migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS baidu_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_configs (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_id_history (
        former_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS edges (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL,
        policy_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        UNIQUE(source_id, target_id)
      );
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        modified_at TEXT,
        md5 TEXT,
        content_hash TEXT,
        media_type TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        scan_id TEXT,
        indexed_at TEXT NOT NULL,
        UNIQUE(node_id, path)
      );
      CREATE INDEX IF NOT EXISTS files_hash_idx ON files(content_hash, size);
      CREATE INDEX IF NOT EXISTS files_md5_idx ON files(md5, size);
      CREATE TABLE IF NOT EXISTS node_databases (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        scan_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO node_databases(node_id, scan_id, updated_at)
      SELECT node_id, COALESCE(MAX(scan_id), 'legacy'), MAX(indexed_at)
      FROM files GROUP BY node_id;
      CREATE TABLE IF NOT EXISTS sync_tasks (
        id TEXT PRIMARY KEY,
        edge_id TEXT REFERENCES edges(id) ON DELETE SET NULL,
        source_node_id TEXT NOT NULL REFERENCES nodes(id),
        target_node_id TEXT NOT NULL REFERENCES nodes(id),
        source_path TEXT,
        target_path TEXT,
        state TEXT NOT NULL,
        progress_json TEXT NOT NULL DEFAULT '{}',
        error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sync_tasks_state_idx ON sync_tasks(state, created_at);
      CREATE TABLE IF NOT EXISTS duplicate_groups (
        id TEXT PRIMARY KEY,
        algorithm TEXT NOT NULL,
        digest TEXT NOT NULL,
        size INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS duplicate_members (
        group_id TEXT NOT NULL REFERENCES duplicate_groups(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        PRIMARY KEY(group_id, file_id)
      );
      CREATE TABLE IF NOT EXISTS media_items (
        file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        duration_s REAL,
        width INTEGER,
        height INTEGER,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS embedding_models (
        model_id TEXT PRIMARY KEY,
        algorithm TEXT NOT NULL,
        dim INTEGER NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS media_embeddings (
        file_id TEXT NOT NULL REFERENCES media_items(file_id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        frame_index INTEGER NOT NULL DEFAULT 0,
        timestamp_s REAL NOT NULL DEFAULT 0,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY(file_id, model_id, frame_index)
      );
      CREATE INDEX IF NOT EXISTS media_embeddings_model_idx ON media_embeddings(model_id);
      CREATE TABLE IF NOT EXISTS media_tags (
        file_id TEXT NOT NULL REFERENCES media_items(file_id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        score REAL NOT NULL,
        category TEXT,
        PRIMARY KEY(file_id, model_id, tag)
      );
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Keep earlier records in task history when an old database has multiple tasks per edge.
      this.db.exec(`
        UPDATE sync_tasks SET edge_id = NULL WHERE id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY edge_id ORDER BY updated_at DESC, created_at DESC, id DESC
            ) AS rank FROM sync_tasks WHERE edge_id IS NOT NULL
          ) WHERE rank > 1
        );
        CREATE UNIQUE INDEX IF NOT EXISTS sync_tasks_edge_idx
          ON sync_tasks(edge_id) WHERE edge_id IS NOT NULL;
      `);
      this.#ensureGraphTasks();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  checkpoint() {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  getStateMeta(key) {
    return this.db.prepare('SELECT value FROM state_meta WHERE key = ?').get(key)?.value ?? null;
  }

  setStateMeta(key, value) {
    this.db.prepare(`
      INSERT INTO state_meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  getFormerNodeIds(nodeId) {
    return this.db.prepare('SELECT former_id FROM node_id_history WHERE node_id = ?')
      .all(nodeId).map((row) => row.former_id);
  }

  getCurrentNodeId(formerId) {
    return this.db.prepare('SELECT node_id FROM node_id_history WHERE former_id = ?')
      .get(formerId)?.node_id ?? formerId;
  }

  initializeNodeIndex(node, formerIds = []) {
    const storedNodeId = this.getStateMeta('node_id');
    const previousId = storedNodeId && storedNodeId !== node.id ? storedNodeId : null;
    if (previousId && !formerIds.includes(previousId)) {
      const error = new Error(`节点数据库属于其他节点：${storedNodeId}`);
      error.code = 'NODE_DATABASE_IDENTITY_MISMATCH';
      throw error;
    }
    this.saveGraph({
      revision: 1,
      allowedTypes: ['folder', 'baidu'],
      allowCycles: false,
      nodes: [node],
      edges: [],
    }, {
      renamedNode: previousId ? { previousId, nextId: node.id } : null,
      indexNodeId: node.id,
    });
    this.setStateMeta('database_role', 'node-index');
    this.setStateMeta('node_type', node.type);
    this.setStateMeta('schema_version', '1');
    this.db.exec(`
      PRAGMA wal_checkpoint(TRUNCATE);
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
    `);
  }

  copyNodeIndexFrom(source, nodeId) {
    const files = source.db.prepare('SELECT * FROM files WHERE node_id = ?').all(nodeId);
    const database = source.db.prepare(
      'SELECT * FROM node_databases WHERE node_id = ?',
    ).get(nodeId);
    if (!files.length && !database) return false;
    const fileIds = files.map((row) => row.id);
    const placeholders = fileIds.map(() => '?').join(',');
    const mediaItems = fileIds.length
      ? source.db.prepare(`SELECT * FROM media_items WHERE file_id IN (${placeholders})`).all(...fileIds)
      : [];
    const embeddings = fileIds.length
      ? source.db.prepare(`SELECT * FROM media_embeddings WHERE file_id IN (${placeholders})`).all(...fileIds)
      : [];
    const tags = fileIds.length
      ? source.db.prepare(`SELECT * FROM media_tags WHERE file_id IN (${placeholders})`).all(...fileIds)
      : [];
    const modelIds = [...new Set([
      ...embeddings.map((row) => row.model_id),
      ...tags.map((row) => row.model_id),
    ])];
    const models = modelIds.length
      ? source.db.prepare(
        `SELECT * FROM embedding_models WHERE model_id IN (${modelIds.map(() => '?').join(',')})`,
      ).all(...modelIds)
      : [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insertFile = this.db.prepare(`
        INSERT OR REPLACE INTO files(
          id, node_id, path, name, kind, size, modified_at, md5, content_hash,
          media_type, metadata_json, scan_id, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of files) {
        insertFile.run(
          row.id, row.node_id, row.path, row.name, row.kind, row.size,
          row.modified_at, row.md5, row.content_hash, row.media_type,
          row.metadata_json, row.scan_id, row.indexed_at,
        );
      }
      if (database) {
        this.db.prepare(`
          INSERT OR REPLACE INTO node_databases(node_id, scan_id, updated_at)
          VALUES (?, ?, ?)
        `).run(database.node_id, database.scan_id, database.updated_at);
      }
      const insertModel = this.db.prepare(`
        INSERT OR REPLACE INTO embedding_models(
          model_id, algorithm, dim, metadata_json, updated_at
        ) VALUES (?, ?, ?, ?, ?)
      `);
      for (const row of models) {
        insertModel.run(
          row.model_id, row.algorithm, row.dim, row.metadata_json, row.updated_at,
        );
      }
      const insertMedia = this.db.prepare(`
        INSERT OR REPLACE INTO media_items(
          file_id, type, duration_s, width, height, metadata_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of mediaItems) {
        insertMedia.run(
          row.file_id, row.type, row.duration_s, row.width, row.height,
          row.metadata_json, row.updated_at,
        );
      }
      const insertEmbedding = this.db.prepare(`
        INSERT OR REPLACE INTO media_embeddings(
          file_id, model_id, frame_index, timestamp_s, dim, vector
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const row of embeddings) {
        insertEmbedding.run(
          row.file_id, row.model_id, row.frame_index, row.timestamp_s, row.dim, row.vector,
        );
      }
      const insertTag = this.db.prepare(`
        INSERT OR REPLACE INTO media_tags(file_id, model_id, tag, score, category)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const row of tags) {
        insertTag.run(row.file_id, row.model_id, row.tag, row.score, row.category);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return true;
  }

  deleteNodeIndex(nodeId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM files WHERE node_id = ?').run(nodeId);
      this.db.prepare('DELETE FROM node_databases WHERE node_id = ?').run(nodeId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  loadGraph() {
    const revision = Number(this.db.prepare(
      "SELECT value FROM state_meta WHERE key = 'graph_revision'",
    ).get()?.value || 0);
    return {
      revision,
      allowedTypes: ['folder', 'baidu'],
      allowCycles: false,
      nodes: this.db.prepare('SELECT * FROM nodes ORDER BY id').all().map((row) => ({
        id: row.id,
        type: row.type,
        name: row.name,
        role: row.role,
        enabled: Boolean(row.enabled),
        metadata: json(row.metadata_json),
      })),
      edges: this.db.prepare('SELECT * FROM edges ORDER BY id').all().map((row) => ({
        id: row.id,
        sourceId: row.source_id,
        targetId: row.target_id,
        enabled: Boolean(row.enabled),
        policy: json(row.policy_json),
        metadata: json(row.metadata_json),
      })),
    };
  }

  saveGraph(snapshot, { renamedNode = null, indexNodeId = null } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nodeIds = new Set(snapshot.nodes.map((node) => node.id));
      const edgeIds = new Set(snapshot.edges.map((edge) => edge.id));
      const upsertNode = this.db.prepare(`
        INSERT INTO nodes(id, type, name, role, enabled, metadata_json) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET type=excluded.type, name=excluded.name,
          role=excluded.role, enabled=excluded.enabled, metadata_json=excluded.metadata_json
      `);
      const formerOwner = this.db.prepare('SELECT node_id FROM node_id_history WHERE former_id = ?');
      for (const node of snapshot.nodes) {
        const reserved = formerOwner.get(node.id);
        if (reserved && !(node.id === renamedNode?.nextId && reserved.node_id === renamedNode.previousId)) {
          throw graphError(GRAPH_ERROR_CODES.NODE_EXISTS, `节点 ID 仍关联其他节点的索引：${node.id}`);
        }
        upsertNode.run(
          node.id,
          node.type,
          node.name,
          node.role,
          Number(node.enabled),
          JSON.stringify(node.metadata),
        );
      }
      if (renamedNode) {
        const { previousId, nextId } = renamedNode;
        this.db.prepare('DELETE FROM node_id_history WHERE former_id = ?').run(nextId);
        for (const [table, column] of [
          ['node_configs', 'node_id'],
          ['node_id_history', 'node_id'],
          ['files', 'node_id'],
          ['node_databases', 'node_id'],
          ['sync_tasks', 'source_node_id'],
          ['sync_tasks', 'target_node_id'],
        ]) {
          this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(nextId, previousId);
        }
        this.db.prepare('INSERT INTO node_id_history(former_id, node_id) VALUES (?, ?)').run(previousId, nextId);
      }
      const upsertEdge = this.db.prepare(`
        INSERT INTO edges(id, source_id, target_id, enabled, policy_json, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET source_id=excluded.source_id,
          target_id=excluded.target_id, enabled=excluded.enabled,
          policy_json=excluded.policy_json, metadata_json=excluded.metadata_json
      `);
      for (const edge of snapshot.edges) {
        upsertEdge.run(
          edge.id,
          edge.sourceId,
          edge.targetId,
          Number(edge.enabled),
          JSON.stringify(edge.policy),
          JSON.stringify(edge.metadata),
        );
      }
      const removeEdge = this.db.prepare('DELETE FROM edges WHERE id = ?');
      const cancelTask = this.db.prepare(`
        UPDATE sync_tasks SET state = 'cancelled', updated_at = ?
        WHERE edge_id = ? AND state IN ('draft', 'pending', 'running')
      `);
      for (const row of this.db.prepare('SELECT id FROM edges').all()) {
        if (!edgeIds.has(row.id)) {
          cancelTask.run(now(), row.id);
          removeEdge.run(row.id);
        }
      }
      const removeNode = this.db.prepare('DELETE FROM nodes WHERE id = ?');
      const removeNodeTasks = this.db.prepare('DELETE FROM sync_tasks WHERE source_node_id = ? OR target_node_id = ?');
      for (const row of this.db.prepare('SELECT id FROM nodes').all()) {
        if (!nodeIds.has(row.id)) {
          removeNodeTasks.run(row.id, row.id);
          removeNode.run(row.id);
        }
      }
      this.#ensureGraphTasks();
      this.setStateMeta('graph_revision', snapshot.revision);
      if (indexNodeId) this.setStateMeta('node_id', indexNodeId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getNodeConfig(nodeId) {
    const row = this.db.prepare('SELECT config_json FROM node_configs WHERE node_id = ?').get(nodeId);
    return row ? json(row.config_json) : null;
  }

  setNodeConfig(nodeId, config) {
    this.db.prepare(`
      INSERT INTO node_configs(node_id, config_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at
    `).run(nodeId, JSON.stringify(config || {}), now());
    return structuredClone(config || {});
  }

  createBaiduConnection({ id, name, config }) {
    const timestamp = now();
    this.db.prepare(`
      INSERT INTO baidu_connections(id, name, config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, name, JSON.stringify(config || {}), timestamp, timestamp);
    return this.getBaiduConnection(id);
  }

  getBaiduConnection(id) {
    const row = this.db.prepare('SELECT * FROM baidu_connections WHERE id = ?').get(id);
    return row ? publicBaiduConnection(row) : null;
  }

  getBaiduConnectionConfig(id) {
    const row = this.db.prepare(
      'SELECT name, config_json FROM baidu_connections WHERE id = ?',
    ).get(id);
    return row ? { name: row.name, config: json(row.config_json) } : null;
  }

  listBaiduConnections() {
    return this.db.prepare(
      'SELECT * FROM baidu_connections ORDER BY updated_at DESC, id',
    ).all().map(publicBaiduConnection);
  }

  findBaiduConnectionByAuthState(state) {
    if (typeof state !== 'string' || !state.trim()) return null;
    for (const row of this.db.prepare('SELECT * FROM baidu_connections').all()) {
      const config = json(row.config_json);
      if (config.pendingAuth?.state === state) {
        return { id: row.id, name: row.name, config };
      }
    }
    return null;
  }

  updateBaiduConnectionConfig(id, config) {
    const result = this.db.prepare(`
      UPDATE baidu_connections SET config_json = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify(config || {}), now(), id);
    if (!result.changes) throw new Error(`百度授权连接不存在：${id}`);
    return structuredClone(config || {});
  }

  updateBaiduConnectionName(id, name) {
    const result = this.db.prepare(
      'UPDATE baidu_connections SET name = ?, updated_at = ? WHERE id = ?',
    ).run(name, now(), id);
    if (!result.changes) throw new Error(`百度授权连接不存在：${id}`);
    return this.getBaiduConnection(id);
  }

  deleteBaiduConnection(id) {
    const result = this.db.prepare('DELETE FROM baidu_connections WHERE id = ?').run(id);
    return Boolean(result.changes);
  }

  upsertFiles(nodeId, entries, scanId) {
    const statement = this.db.prepare(`
      INSERT INTO files(
        id, node_id, path, name, kind, size, modified_at, md5, content_hash,
        media_type, metadata_json, scan_id, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id, path) DO UPDATE SET
        name=excluded.name, kind=excluded.kind, size=excluded.size,
        modified_at=excluded.modified_at, md5=excluded.md5,
        content_hash=excluded.content_hash, media_type=excluded.media_type,
        metadata_json=excluded.metadata_json, scan_id=excluded.scan_id,
        indexed_at=excluded.indexed_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of entries) {
        statement.run(
          entry.id,
          nodeId,
          entry.path,
          entry.name,
          entry.kind,
          entry.size || 0,
          entry.modifiedAt || null,
          entry.md5 || null,
          entry.contentHash || null,
          entry.mediaType || null,
          JSON.stringify(entry.metadata || {}),
          scanId,
          now(),
        );
      }
      this.db.prepare('DELETE FROM files WHERE node_id = ? AND scan_id IS NOT ?').run(nodeId, scanId);
      this.db.prepare(`
        INSERT INTO node_databases(node_id, scan_id, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET scan_id = excluded.scan_id, updated_at = excluded.updated_at
      `).run(nodeId, scanId, now());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.listFiles({ nodeId });
  }

  listFiles({ nodeId = null, kind = null, mediaType = null } = {}) {
    const conditions = [];
    const values = [];
    if (nodeId) { conditions.push('node_id = ?'); values.push(nodeId); }
    if (kind) { conditions.push('kind = ?'); values.push(kind); }
    if (mediaType) { conditions.push('media_type = ?'); values.push(mediaType); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM files ${where} ORDER BY node_id, path`).all(...values).map(rowToFile);
  }

  getFile(fileId) {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    return row ? rowToFile(row) : null;
  }

  catalogFiles({ nodeId, mediaType, limit = 0, offset = 0 }) {
    const filter = mediaType === 'other' ? 'AND media_type IS NULL' : mediaType ? 'AND media_type = ?' : '';
    const params = filter.includes('?') ? [nodeId, mediaType] : [nodeId];
    const where = `WHERE node_id = ? AND kind = 'file' ${filter}`;
    const { total } = this.db.prepare(`SELECT COUNT(*) AS total FROM files ${where}`).get(...params);
    const files = limit ? this.db.prepare(`
      SELECT id, name, path, node_id AS nodeId, size, modified_at AS modifiedAt, media_type AS mediaType
      FROM files ${where} ORDER BY path LIMIT ? OFFSET ?
    `).all(...params, limit, offset) : [];
    return { total, files };
  }

  catalogModels({ nodeId, mediaType }) {
    return this.db.prepare(`
      SELECT DISTINCT e.model_id AS modelId
      FROM media_embeddings e
      JOIN files f ON f.id = e.file_id
      JOIN media_items m ON m.file_id = f.id
      WHERE f.node_id = ? AND f.kind = 'file' AND (? IS NULL OR m.type = ?)
    `).all(nodeId, mediaType, mediaType).map(({ modelId }) => modelId);
  }

  deleteMediaForFiles(fileIds) {
    if (!fileIds.length) return;
    const statement = this.db.prepare('DELETE FROM media_items WHERE file_id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const fileId of fileIds) statement.run(fileId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getNodeDatabase(nodeId) {
    const row = this.db.prepare(
      'SELECT scan_id, updated_at FROM node_databases WHERE node_id = ?',
    ).get(nodeId);
    return row ? {
      exists: true,
      scanId: row.scan_id,
      updatedAt: row.updated_at,
    } : {
      exists: false,
      scanId: null,
      updatedAt: null,
    };
  }

  getIndexedFileStats(nodeId) {
    return indexedFileStats(this.db, nodeId);
  }

  *mediaTagAssignments(nodeId) {
    yield* this.db.prepare(`
      SELECT DISTINCT t.file_id AS fileId, t.tag AS name
      FROM media_tags t JOIN files f ON f.id = t.file_id
      WHERE f.node_id = ? ORDER BY t.file_id
    `).iterate(nodeId);
  }

  getNodeComputeIndex(nodeId, tagOverrides = new Map()) {
    const models = this.db.prepare(`
      SELECT e.model_id, COALESCE(m.algorithm, 'clip') algorithm,
        MAX(e.dim) dim, COUNT(*) vectors, COUNT(DISTINCT e.file_id) files
      FROM media_embeddings e
      JOIN files f ON f.id = e.file_id
      LEFT JOIN embedding_models m ON m.model_id = e.model_id
      WHERE f.node_id = ?
      GROUP BY e.model_id, m.algorithm
      ORDER BY e.model_id
    `).all(nodeId).map((row) => ({
      id: row.model_id,
      algorithm: row.algorithm,
      dim: row.dim,
      vectors: row.vectors,
      files: row.files,
    }));
    const embeddingRows = this.db.prepare(`
      SELECT e.file_id, COUNT(*) vectors, GROUP_CONCAT(DISTINCT e.model_id) model_ids
      FROM media_embeddings e
      JOIN files f ON f.id = e.file_id
      WHERE f.node_id = ?
      GROUP BY e.file_id
    `).all(nodeId);
    const tagRows = this.db.prepare(`
      SELECT t.file_id, t.model_id, t.tag, t.score, t.category
      FROM media_tags t
      JOIN files f ON f.id = t.file_id
      WHERE f.node_id = ?
      ORDER BY t.file_id, t.score DESC, t.tag
    `).all(nodeId);
    const fileIndexes = {};
    const seenTags = new Map();
    for (const row of embeddingRows) {
      fileIndexes[row.file_id] = {
        clipModels: row.model_ids ? row.model_ids.split(',') : [],
        clipVectors: row.vectors,
        tags: [],
      };
    }
    for (const row of tagRows) {
      const name = tagOverrides.has(row.tag) ? tagOverrides.get(row.tag) : row.tag;
      if (name === null) continue;
      if (!seenTags.has(row.file_id)) seenTags.set(row.file_id, new Set());
      const names = seenTags.get(row.file_id);
      if (names.has(name)) continue;
      names.add(name);
      const index = fileIndexes[row.file_id] ||= {
        clipModels: [],
        clipVectors: 0,
        tags: [],
      };
      if (index.tags.length < 8) {
        index.tags.push({
          modelId: row.model_id,
          name,
          score: row.score,
          category: row.category,
        });
      }
    }
    return {
      models,
      summary: {
        embeddedFiles: embeddingRows.length,
        embeddingVectors: embeddingRows.reduce((total, row) => total + row.vectors, 0),
        classifiedFiles: seenTags.size,
        tags: [...seenTags.values()].reduce((total, names) => total + names.size, 0),
      },
      files: fileIndexes,
    };
  }

  getFile(fileId) {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    return row ? rowToFile(row) : null;
  }

  saveDuplicateGroups(groups) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM duplicate_members; DELETE FROM duplicate_groups;');
      const addGroup = this.db.prepare(`
        INSERT INTO duplicate_groups(id, algorithm, digest, size, updated_at) VALUES (?, ?, ?, ?, ?)
      `);
      const addMember = this.db.prepare(
        'INSERT INTO duplicate_members(group_id, file_id) VALUES (?, ?)',
      );
      for (const group of groups) {
        addGroup.run(group.id, group.algorithm, group.digest, group.size, now());
        for (const file of group.files) addMember.run(group.id, file.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listDuplicateGroups() {
    const groups = this.db.prepare('SELECT * FROM duplicate_groups ORDER BY size DESC, id').all();
    const members = this.db.prepare(`
      SELECT m.group_id, f.* FROM duplicate_members m
      JOIN files f ON f.id = m.file_id ORDER BY f.node_id, f.path
    `).all();
    return groups.map((group) => ({
      id: group.id,
      algorithm: group.algorithm,
      digest: group.digest,
      size: group.size,
      files: members.filter((row) => row.group_id === group.id).map(rowToFile),
    }));
  }

  createSyncTask(task) {
    const timestamp = now();
    this.db.prepare(`
      INSERT INTO sync_tasks(
        id, edge_id, source_node_id, target_node_id, source_path, target_path,
        state, progress_json, error_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      task.id,
      task.edgeId || null,
      task.sourceNodeId,
      task.targetNodeId,
      task.sourcePath || null,
      task.targetPath || null,
      task.state || 'pending',
      JSON.stringify(task.progress || {}),
      timestamp,
      timestamp,
    );
    return this.getSyncTask(task.id);
  }

  #ensureGraphTasks() {
    const timestamp = now();
    this.db.prepare(`
      UPDATE sync_tasks AS t
      SET source_node_id = e.source_id, target_node_id = e.target_id, updated_at = ?
      FROM edges AS e
      WHERE t.edge_id = e.id AND (t.source_node_id <> e.source_id OR t.target_node_id <> e.target_id)
    `).run(timestamp);
    this.db.prepare(`
      INSERT INTO sync_tasks(id, edge_id, source_node_id, target_node_id, state, created_at, updated_at)
      SELECT lower(hex(randomblob(16))), e.id, e.source_id, e.target_id, 'draft', ?, ?
      FROM edges AS e
      WHERE NOT EXISTS (SELECT 1 FROM sync_tasks AS t WHERE t.edge_id = e.id)
    `).run(timestamp, timestamp);
  }

  getSyncTaskForEdge(edgeId) {
    const row = this.db.prepare('SELECT * FROM sync_tasks WHERE edge_id = ?').get(edgeId);
    return row ? this.#task(row) : null;
  }

  getSyncTask(id) {
    const row = this.db.prepare('SELECT * FROM sync_tasks WHERE id = ?').get(id);
    return row ? this.#task(row) : null;
  }

  listSyncTasks({ state = null } = {}) {
    const rows = state
      ? this.db.prepare('SELECT * FROM sync_tasks WHERE state = ? ORDER BY created_at').all(state)
      : this.db.prepare('SELECT * FROM sync_tasks ORDER BY created_at').all();
    return rows.map((row) => this.#task(row));
  }

  updateSyncTask(id, patch) {
    const current = this.getSyncTask(id);
    if (!current) return null;
    this.db.prepare(`
      UPDATE sync_tasks SET state = ?, progress_json = ?, error_json = ?, updated_at = ? WHERE id = ?
    `).run(
      patch.state || current.state,
      JSON.stringify(patch.progress ?? current.progress),
      patch.error === undefined ? (current.error ? JSON.stringify(current.error) : null) : JSON.stringify(patch.error),
      now(),
      id,
    );
    return this.getSyncTask(id);
  }

  #task(row) {
    return {
      id: row.id,
      edgeId: row.edge_id,
      sourceNodeId: row.source_node_id,
      targetNodeId: row.target_node_id,
      sourcePath: row.source_path,
      targetPath: row.target_path,
      state: row.state,
      progress: json(row.progress_json),
      error: row.error_json ? json(row.error_json) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertMedia(input) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO media_items(file_id, type, duration_s, width, height, metadata_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET type=excluded.type, duration_s=excluded.duration_s,
          width=excluded.width, height=excluded.height, metadata_json=excluded.metadata_json,
          updated_at=excluded.updated_at
      `).run(
        input.fileId,
        input.type,
        input.durationS ?? null,
        input.width ?? null,
        input.height ?? null,
        JSON.stringify(input.metadata || {}),
        now(),
      );
      const modelId = input.modelId;
      if (modelId) {
        const firstVector = input.frames?.find((frame) => frame.vector?.length)?.vector || [];
        this.db.prepare(`
          INSERT INTO embedding_models(model_id, algorithm, dim, metadata_json, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(model_id) DO UPDATE SET
            algorithm=excluded.algorithm, dim=excluded.dim,
            metadata_json=excluded.metadata_json, updated_at=excluded.updated_at
        `).run(
          modelId,
          input.algorithm || 'clip',
          firstVector.length,
          JSON.stringify(input.modelMetadata || {}),
          now(),
        );
        this.db.prepare('DELETE FROM media_embeddings WHERE file_id = ? AND model_id = ?')
          .run(input.fileId, modelId);
        this.db.prepare('DELETE FROM media_tags WHERE file_id = ? AND model_id = ?')
          .run(input.fileId, modelId);
        const addEmbedding = this.db.prepare(`
          INSERT INTO media_embeddings(file_id, model_id, frame_index, timestamp_s, dim, vector)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const frame of input.frames || []) {
          const vector = Float32Array.from(frame.vector);
          addEmbedding.run(
            input.fileId,
            modelId,
            frame.frameIndex || 0,
            frame.timestampS || 0,
            vector.length,
            new Uint8Array(vector.buffer),
          );
        }
        const addTag = this.db.prepare(`
          INSERT INTO media_tags(file_id, model_id, tag, score, category) VALUES (?, ?, ?, ?, ?)
        `);
        for (const tag of input.tags || []) {
          addTag.run(input.fileId, modelId, tag.name, tag.score, tag.category || null);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  searchMedia({ modelId, vector = null, text = null, limit = 20, nodeId = null, mediaType = null, tagOverrides = new Map() }) {
    const capped = Math.max(1, Math.min(100, Number(limit) || 20));
    if (vector) {
      const query = Float32Array.from(vector);
      const norm = Math.hypot(...query) || 1;
      const rows = this.db.prepare(`
        SELECT e.*, f.node_id, f.path, f.name, f.size, f.modified_at, m.type, m.metadata_json
        FROM media_embeddings e
        JOIN media_items m ON m.file_id = e.file_id
        JOIN files f ON f.id = e.file_id
        WHERE e.model_id = ? AND (? IS NULL OR f.node_id = ?) AND (? IS NULL OR m.type = ?)
      `).iterate(modelId, nodeId, nodeId, mediaType, mediaType);
      const best = new Map();
      for (const row of rows) {
        if (row.dim !== query.length) continue;
        const candidate = new Float32Array(
          row.vector.buffer,
          row.vector.byteOffset,
          row.vector.byteLength / Float32Array.BYTES_PER_ELEMENT,
        );
        let dot = 0;
        let candidateNorm = 0;
        for (let index = 0; index < query.length; index += 1) {
          dot += query[index] * candidate[index];
          candidateNorm += candidate[index] ** 2;
        }
        const score = dot / (norm * (Math.sqrt(candidateNorm) || 1));
        if (!best.has(row.file_id) || score > best.get(row.file_id).score) {
          best.set(row.file_id, {
            fileId: row.file_id,
            nodeId: row.node_id,
            path: row.path,
            name: row.name,
            type: row.type,
            size: row.size,
            modifiedAt: row.modified_at,
            score,
            frameIndex: row.frame_index,
            timestampS: row.timestamp_s,
            metadata: json(row.metadata_json),
          });
        }
      }
      return [...best.values()].sort((a, b) => b.score - a.score).slice(0, capped);
    }
    const pattern = `%${String(text || '').trim()}%`;
    return this.db.prepare(`
      SELECT t.file_id, MAX(t.score) score, f.node_id, f.path, f.name, m.type, m.metadata_json
      FROM media_tags t
      JOIN media_items m ON m.file_id = t.file_id
      JOIN files f ON f.id = t.file_id
      LEFT JOIN json_each(?) override ON override.key = t.tag
      WHERE t.model_id = ? AND (CASE WHEN override.key IS NULL THEN t.tag ELSE override.value END) LIKE ?
      GROUP BY t.file_id ORDER BY score DESC LIMIT ?
    `).all(JSON.stringify(Object.fromEntries(tagOverrides)), modelId, pattern, capped).map((row) => ({
      fileId: row.file_id,
      nodeId: row.node_id,
      path: row.path,
      name: row.name,
      type: row.type,
      score: row.score,
      metadata: json(row.metadata_json),
    }));
  }
}
