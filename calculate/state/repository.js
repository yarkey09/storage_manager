import { chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GRAPH_ERROR_CODES, graphError } from '../core/errors.js';
import { MAX_MEDIA_ANALYSIS_BYTES } from '../core/media-analysis.js';
import { DEFAULT_NODE_TYPES } from '../graph/node-graph.js';
import { MACOS_VOLUME_METADATA_NAMES } from '../../node/folder/index.js';

function json(value, fallback = {}) {
  if (value == null || value === '') return structuredClone(fallback);
  return JSON.parse(value);
}

function now() {
  return new Date().toISOString();
}

const DUPLICATE_MEDIA_BITS = new Map([['image', 1], ['video', 2], ['other', 4]]);
function duplicateMediaMask(files) {
  return files.reduce((mask, file) => mask | (DUPLICATE_MEDIA_BITS.get(file.mediaType) ?? 4), 0);
}

function indexedFileStats(db, nodeId, rootPath) {
  if (!db.prepare('SELECT 1 FROM node_databases WHERE node_id = ?').get(nodeId)) return null;
  return db.prepare(`
    SELECT COUNT(*) AS files, COALESCE(SUM(f.size), 0) AS bytes,
      COUNT(CASE WHEN f.md5 IS NOT NULL AND TRIM(f.md5) <> '' THEN 1 END) AS fingerprintedFiles,
      COUNT(CASE WHEN f.media_type = 'image' THEN 1 END) AS imageFiles,
      COUNT(CASE WHEN f.media_type = 'video' THEN 1 END) AS videoFiles,
      COUNT(CASE WHEN f.media_type IN ('image', 'video') THEN 1 END) AS mediaFiles,
      COALESCE(SUM(CASE WHEN f.media_type IN ('image', 'video') THEN f.size END), 0) AS mediaBytes,
      COUNT(CASE WHEN f.media_type IN ('image', 'video') AND f.size <= ${MAX_MEDIA_ANALYSIS_BYTES} THEN 1 END)
        AS analysisEligibleFiles,
      COUNT(CASE WHEN f.media_type IN ('image', 'video') AND f.size <= ${MAX_MEDIA_ANALYSIS_BYTES} AND EXISTS (
        SELECT 1 FROM media_embeddings e
        LEFT JOIN embedding_models m ON m.model_id = e.model_id
        WHERE e.file_id = f.id AND COALESCE(m.algorithm, 'clip') = 'clip'
      ) THEN 1 END) AS analyzedFiles
    FROM files f WHERE f.node_id = ? AND f.kind = 'file'
      AND (f.path = ? || f.name OR EXISTS (SELECT 1 FROM nodes n WHERE n.id = f.node_id AND n.type = 'photos'))
  `).get(nodeId, rootPath ? `${rootPath.replace(/\/+$/, '')}/` : '');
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
    appName: row.app_name ?? null,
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

  static readIndexedFileStats(file, nodeId, rootPath) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return indexedFileStats(db, nodeId, rootPath);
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
      CREATE TABLE IF NOT EXISTS duplicate_cache (
        scope TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL UNIQUE,
        header_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS duplicate_cache_groups (
        scope TEXT NOT NULL REFERENCES duplicate_cache(scope) ON DELETE CASCADE,
        group_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        group_json TEXT NOT NULL,
        PRIMARY KEY (scope, group_id),
        UNIQUE (scope, position)
      );
      CREATE TABLE IF NOT EXISTS duplicate_cache_members (
        file_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        group_id TEXT NOT NULL,
        PRIMARY KEY (file_id, scope, group_id),
        FOREIGN KEY (scope, group_id) REFERENCES duplicate_cache_groups(scope, group_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS duplicate_cache_members_group ON duplicate_cache_members(scope, group_id);
      CREATE TABLE IF NOT EXISTS cleanup_cache (
        scope TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL UNIQUE,
        checked_at TEXT NOT NULL,
        nodes_json TEXT NOT NULL,
        total INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cleanup_cache_files (
        snapshot_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        size INTEGER NOT NULL,
        file_json TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, file_id)
      );
      CREATE INDEX IF NOT EXISTS cleanup_cache_order ON cleanup_cache_files(snapshot_id, size DESC, file_id);
      CREATE INDEX IF NOT EXISTS cleanup_cache_by_file ON cleanup_cache_files(file_id, snapshot_id);
      CREATE TABLE IF NOT EXISTS background_tasks (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        task_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS background_tasks_recent ON background_tasks(state, updated_at DESC);
      CREATE TABLE IF NOT EXISTS baidu_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        app_name TEXT,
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
      CREATE TABLE IF NOT EXISTS directory_topologies (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        snapshot_json TEXT NOT NULL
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
      CREATE INDEX IF NOT EXISTS files_node_id_idx ON files(node_id, id);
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
      if (!this.db.prepare('PRAGMA table_info(baidu_connections)').all().some(({ name }) => name === 'app_name')) {
        this.db.exec('ALTER TABLE baidu_connections ADD COLUMN app_name TEXT');
      }
      if (!this.db.prepare('PRAGMA table_info(duplicate_cache_groups)').all().some(({ name }) => name === 'media_mask')) {
        this.db.exec(`
          ALTER TABLE duplicate_cache_groups ADD COLUMN media_mask INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE duplicate_cache_groups ADD COLUMN file_count INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE duplicate_cache_groups ADD COLUMN file_size INTEGER NOT NULL DEFAULT 0;
          UPDATE duplicate_cache_groups SET
            media_mask = (SELECT SUM(DISTINCT CASE json_extract(value, '$.mediaType')
              WHEN 'image' THEN 1 WHEN 'video' THEN 2 ELSE 4 END) FROM json_each(group_json, '$.files')),
            file_count = json_array_length(group_json, '$.files'),
            file_size = json_extract(group_json, '$.size');
        `);
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS duplicate_cache_groups_reclaimable
          ON duplicate_cache_groups(scope, ((file_count - 1) * file_size) DESC, position);
      `);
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
      // Older catalogs recorded the header check but still assigned a type by extension.
      const confirmedSidecars = `
        SELECT f.id FROM files f JOIN nodes n ON n.id = f.node_id
        WHERE n.type = 'folder' AND f.media_type IS NOT NULL AND f.name GLOB '._?*'
          AND json_type(f.metadata_json, '$.appleDouble') = 'true'
      `;
      this.db.exec(`
        DELETE FROM media_items WHERE file_id IN (${confirmedSidecars});
        UPDATE files SET media_type = NULL WHERE id IN (${confirmedSidecars});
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

  listDirectoryTopologies() {
    return this.db.prepare('SELECT node_id, snapshot_json FROM directory_topologies').all()
      .map(({ node_id, snapshot_json }) => [node_id, JSON.parse(snapshot_json)]);
  }

  saveDirectoryTopology(nodeId, snapshot) {
    this.db.prepare(`
      INSERT INTO directory_topologies(node_id, snapshot_json) VALUES (?, ?)
      ON CONFLICT(node_id) DO UPDATE SET snapshot_json = excluded.snapshot_json
    `).run(nodeId, JSON.stringify(snapshot));
  }

  deleteDirectoryTopology(nodeId) {
    this.db.prepare('DELETE FROM directory_topologies WHERE node_id = ?').run(nodeId);
  }

  getFormerNodeIds(nodeId) {
    return this.db.prepare('SELECT former_id FROM node_id_history WHERE node_id = ?')
      .all(nodeId).map((row) => row.former_id);
  }

  getCurrentNodeId(formerId) {
    return this.db.prepare('SELECT node_id FROM node_id_history WHERE former_id = ?')
      .get(formerId)?.node_id ?? formerId;
  }

  initializeNodeIndex(node, formerIds = [], { importBaiduFileId, baiduRootPath, forgetPreviousNodeId = false } = {}) {
    const storedNodeId = this.getStateMeta('node_id');
    const previousId = storedNodeId && storedNodeId !== node.id ? storedNodeId : null;
    const portable = previousId && (forgetPreviousNodeId || !formerIds.includes(previousId)) && importBaiduFileId;
    if (previousId && !formerIds.includes(previousId) && !portable) {
      const error = new Error(`节点数据库属于其他节点：${storedNodeId}`);
      error.code = 'NODE_DATABASE_IDENTITY_MISMATCH';
      throw error;
    }
    this.saveGraph({
      revision: 1,
      allowedTypes: [...DEFAULT_NODE_TYPES],
      allowCycles: false,
      nodes: [node],
      edges: [],
    }, {
      renamedNode: previousId ? { previousId, nextId: node.id, forgetPreviousNodeId } : null,
      indexNodeId: node.id,
      rekeyIndexFiles: portable || null,
    });
    this.setStateMeta('database_role', 'node-index');
    this.setStateMeta('node_type', node.type);
    this.setStateMeta('schema_version', '1');
    if (baiduRootPath) this.setStateMeta('baidu_root_path', baiduRootPath);
    this.db.exec(`
      PRAGMA wal_checkpoint(TRUNCATE);
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
    `);
  }

  copyNodeIndexFrom(source, nodeId, { targetId = nodeId, mapFile = (row) => row } = {}) {
    const mappings = new Map();
    const files = source.db.prepare('SELECT * FROM files WHERE node_id = ?').all(nodeId).flatMap((row) => {
      const mapped = mapFile(row);
      if (!mapped) return [];
      mappings.set(row.id, mapped.id);
      return [{ ...row, ...mapped, node_id: targetId }];
    });
    const database = source.db.prepare(
      'SELECT * FROM node_databases WHERE node_id = ?',
    ).get(nodeId);
    if (!files.length && !database) return false;
    const selectMedia = (table) => source.db.prepare(`
      SELECT media.* FROM ${table} media JOIN files ON files.id = media.file_id WHERE files.node_id = ?
    `).all(nodeId).filter((row) => mappings.has(row.file_id))
      .map((row) => ({ ...row, file_id: mappings.get(row.file_id) }));
    const mediaItems = selectMedia('media_items');
    const embeddings = selectMedia('media_embeddings');
    const tags = selectMedia('media_tags');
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
        `).run(targetId, database.scan_id, database.updated_at);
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
      allowedTypes: [...DEFAULT_NODE_TYPES],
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

  saveGraph(snapshot, { renamedNode = null, indexNodeId = null, rekeyIndexFiles = null } = {}) {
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
        const { previousId, nextId, forgetPreviousNodeId } = renamedNode;
        this.db.prepare('DELETE FROM node_id_history WHERE former_id = ?').run(nextId);
        for (const [table, column] of [
          ['node_configs', 'node_id'],
          ['directory_topologies', 'node_id'],
          ['files', 'node_id'],
          ['node_databases', 'node_id'],
          ['sync_tasks', 'source_node_id'],
          ['sync_tasks', 'target_node_id'],
        ]) {
          this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(nextId, previousId);
        }
        if (!forgetPreviousNodeId) {
          this.db.prepare('UPDATE node_id_history SET node_id = ? WHERE node_id = ?').run(nextId, previousId);
          this.db.prepare('INSERT INTO node_id_history(former_id, node_id) VALUES (?, ?)').run(previousId, nextId);
        }
      }
      if (rekeyIndexFiles) {
        this.db.exec('PRAGMA defer_foreign_keys = ON');
        const updates = [
          ['files', 'id'],
          ['media_items', 'file_id'],
          ['media_embeddings', 'file_id'],
          ['media_tags', 'file_id'],
          ['duplicate_members', 'file_id'],
        ].map(([table, column]) => this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`));
        for (const { id, path } of this.db.prepare('SELECT id, path FROM files WHERE node_id = ?').all(indexNodeId)) {
          const nextId = rekeyIndexFiles(path);
          if (nextId !== id) for (const update of updates) update.run(nextId, id);
        }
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

  createBaiduConnection({ id, name, appName = null, config }) {
    const timestamp = now();
    this.db.prepare(`
      INSERT INTO baidu_connections(id, name, app_name, config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, name, appName, JSON.stringify(config || {}), timestamp, timestamp);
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

  setBaiduConnectionAppName(id, appName) {
    this.db.prepare('UPDATE baidu_connections SET app_name = ? WHERE id = ?').run(appName, id);
    return this.getBaiduConnection(id);
  }

  deleteBaiduConnection(id) {
    const result = this.db.prepare('DELETE FROM baidu_connections WHERE id = ?').run(id);
    return Boolean(result.changes);
  }

  upsertFiles(nodeId, entries, scanId, { catalogScope, invalidateMedia = [] } = {}) {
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
      if (invalidateMedia.length) {
        const remove = this.db.prepare('DELETE FROM media_items WHERE file_id = ?');
        for (const id of invalidateMedia) remove.run(id);
      }
      if (catalogScope) this.setStateMeta('catalog_scope', catalogScope);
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

  deleteIndexedFile(nodeId, fileId) {
    this.db.prepare("DELETE FROM files WHERE node_id = ? AND id = ? AND kind = 'file'").run(nodeId, fileId);
  }

  duplicateFileCount(nodeId, excluded = []) {
    return this.db.prepare(`
      SELECT COUNT(*) AS total FROM files WHERE node_id = ? AND path > '' AND kind = 'file'
        AND (content_hash <> '' OR md5 <> '')
        AND id NOT IN (SELECT value FROM json_each(?))
    `).get(nodeId, JSON.stringify([...excluded])).total;
  }

  saveDuplicateCache(header, groups) {
    const scope = header.nodeId ?? '';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM duplicate_cache WHERE scope = ?').run(scope);
      this.db.prepare('INSERT INTO duplicate_cache VALUES (?, ?, ?)').run(scope, header.id, JSON.stringify(header));
      const insert = this.db.prepare(`
        INSERT INTO duplicate_cache_groups(scope, group_id, position, group_json, media_mask, file_count, file_size)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const member = this.db.prepare('INSERT INTO duplicate_cache_members VALUES (?, ?, ?)');
      groups.forEach((group, position) => {
        insert.run(scope, group.id, position, JSON.stringify(group), duplicateMediaMask(group.files), group.files.length, group.size);
        for (const { id } of group.files) member.run(id, scope, group.id);
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getDuplicateCache(snapshotId, nodeId = null) {
    const row = snapshotId
      ? this.db.prepare('SELECT header_json FROM duplicate_cache WHERE snapshot_id = ?').get(snapshotId)
      : this.db.prepare('SELECT header_json FROM duplicate_cache WHERE scope = ?').get(nodeId ?? '');
    return row ? JSON.parse(row.header_json) : null;
  }

  duplicateCacheStats(nodeId, mediaType) {
    return this.db.prepare(`
      SELECT COUNT(*) AS totalGroups, COALESCE(SUM(file_count), 0) AS totalFiles,
        COALESCE(SUM((file_count - 1) * file_size), 0) AS reclaimable
      FROM duplicate_cache_groups WHERE scope = ? AND (media_mask & ?) <> 0
    `).get(nodeId ?? '', DUPLICATE_MEDIA_BITS.get(mediaType) ?? 7);
  }

  duplicateCachePage(nodeId, offset, limit, mediaType) {
    const bit = DUPLICATE_MEDIA_BITS.get(mediaType);
    return this.db.prepare(`
      SELECT group_json FROM duplicate_cache_groups WHERE scope = ? ${bit ? 'AND (media_mask & ?) <> 0' : ''}
      ORDER BY (file_count - 1) * file_size DESC, position LIMIT ? OFFSET ?
    `).all(nodeId ?? '', ...(bit ? [bit] : []), limit, offset).map(({ group_json }) => JSON.parse(group_json));
  }

  getDuplicateCacheGroup(nodeId, groupId) {
    const row = this.db.prepare('SELECT group_json FROM duplicate_cache_groups WHERE scope = ? AND group_id = ?')
      .get(nodeId ?? '', groupId);
    return row ? JSON.parse(row.group_json) : null;
  }

  duplicateCacheSidecars(nodeId) {
    return this.db.prepare(`
      SELECT member.value AS file
      FROM duplicate_cache_groups g, json_each(g.group_json, '$.files') member
      WHERE g.scope = ? AND INSTR(g.group_json, '"name":"._') > 0
        AND SUBSTR(json_extract(member.value, '$.name'), 1, 2) = '._'
    `).all(nodeId ?? '').map(({ file }) => JSON.parse(file));
  }

  markDuplicateCacheSidecarsFiltered(header) {
    this.db.prepare('UPDATE duplicate_cache SET header_json = ? WHERE snapshot_id = ?')
      .run(JSON.stringify({ ...header, appleDoubleFiltered: true }), header.id);
  }

  discardUnpublishedCleanupCaches() {
    this.db.exec('DELETE FROM cleanup_cache_files WHERE snapshot_id NOT IN (SELECT snapshot_id FROM cleanup_cache)');
  }

  stageCleanupCacheFiles(snapshotId, files) {
    const insert = this.db.prepare('INSERT INTO cleanup_cache_files VALUES (?, ?, ?, ?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const file of files) insert.run(snapshotId, file.id, file.size, JSON.stringify(file));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  discardCleanupCacheFiles(snapshotId) {
    this.db.prepare('DELETE FROM cleanup_cache_files WHERE snapshot_id = ?').run(snapshotId);
  }

  publishCleanupCache(scope, snapshotId, checkedAt, nodes, total) {
    const previous = this.db.prepare('SELECT snapshot_id FROM cleanup_cache WHERE scope = ?').get(scope);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO cleanup_cache VALUES (?, ?, ?, ?, ?)')
        .run(scope, snapshotId, checkedAt, JSON.stringify(nodes), total);
      if (previous) this.discardCleanupCacheFiles(previous.snapshot_id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cleanupCachePage(scope, offset, limit) {
    const header = this.db.prepare('SELECT * FROM cleanup_cache WHERE scope = ?').get(scope);
    if (!header) return null;
    const effectiveOffset = header.total > 0 && offset >= header.total ? Math.floor((header.total - 1) / limit) * limit : offset;
    const files = this.db.prepare(`
      SELECT file_json FROM cleanup_cache_files WHERE snapshot_id = ?
      ORDER BY size DESC, file_id LIMIT ? OFFSET ?
    `).all(header.snapshot_id, limit, effectiveOffset).map(({ file_json }) => JSON.parse(file_json));
    return { checkedAt: header.checked_at, total: header.total, offset: header.total ? effectiveOffset : 0,
      nodes: JSON.parse(header.nodes_json), files };
  }

  removeDeletedCleanupCacheFiles(deleted) {
    const ids = JSON.stringify([...deleted]);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const matches = this.db.prepare(`
        SELECT snapshot_id, COUNT(*) AS removed FROM cleanup_cache_files
        WHERE file_id IN (SELECT value FROM json_each(?)) GROUP BY snapshot_id
      `).all(ids);
      const update = this.db.prepare('UPDATE cleanup_cache SET total = total - ? WHERE snapshot_id = ?');
      for (const { snapshot_id, removed } of matches) update.run(removed, snapshot_id);
      this.db.prepare('DELETE FROM cleanup_cache_files WHERE file_id IN (SELECT value FROM json_each(?))').run(ids);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  indexedSidecars(nodeId) {
    return this.db.prepare(`
      SELECT id, path, size, modified_at AS modifiedAt, json_extract(metadata_json, '$.appleDouble') AS appleDouble
      FROM files WHERE node_id = ? AND kind = 'file' AND name GLOB '._?*'
    `).all(nodeId);
  }

  saveMediaSidecarChecks(nodeId, checks) {
    if (!checks.length) return;
    const update = this.db.prepare(`
      UPDATE files SET metadata_json = json_set(metadata_json, '$.appleDouble', json(?)),
        media_type = CASE WHEN ? THEN NULL ELSE media_type END
      WHERE node_id = ? AND id = ?
    `);
    const removeMedia = this.db.prepare('DELETE FROM media_items WHERE file_id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [id, appleDouble] of checks) {
        if (update.run(JSON.stringify(appleDouble), Number(appleDouble), nodeId, id).changes && appleDouble) {
          removeMedia.run(id);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateDuplicateCachesAfterDeletion(deleted, newId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ids = JSON.stringify([...deleted]);
      const matches = this.db.prepare(`
        SELECT g.scope, g.group_json, c.header_json FROM (
          SELECT DISTINCT scope, group_id FROM duplicate_cache_members
          WHERE file_id IN (SELECT value FROM json_each(?))
        ) m JOIN duplicate_cache_groups g USING (scope, group_id) JOIN duplicate_cache c USING (scope)
      `).all(ids);
      const update = this.db.prepare('UPDATE duplicate_cache SET snapshot_id = ?, header_json = ? WHERE scope = ?');
      const updateGroup = this.db.prepare(`
        UPDATE duplicate_cache_groups SET group_json = ?, media_mask = ?, file_count = ? WHERE scope = ? AND group_id = ?
      `);
      const removeGroup = this.db.prepare('DELETE FROM duplicate_cache_groups WHERE scope = ? AND group_id = ?');
      const headers = new Map();
      for (const row of matches) {
        const group = JSON.parse(row.group_json);
        const files = group.files.filter(({ id }) => !deleted.has(id));
        const removed = group.files.length - files.length;
        if (!removed) continue;
        if (!headers.has(row.scope)) headers.set(row.scope, JSON.parse(row.header_json));
        const header = headers.get(row.scope);
        header.checkedCount -= removed;
        header.totalFiles -= files.length > 1 ? removed : group.files.length;
        header.reclaimable -= Math.min(removed, group.files.length - 1) * group.size;
        if (files.length > 1) {
          updateGroup.run(JSON.stringify({ ...group, files }), duplicateMediaMask(files), files.length, row.scope, group.id);
        } else {
          header.totalGroups -= 1;
          removeGroup.run(row.scope, group.id);
        }
      }
      this.db.prepare('DELETE FROM duplicate_cache_members WHERE file_id IN (SELECT value FROM json_each(?))').run(ids);
      for (const [scope, header] of headers) {
        header.id = newId();
        update.run(header.id, JSON.stringify(header), scope);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  duplicateFileBatch(nodeId, after, limit, pathsOnly = false) {
    return this.db.prepare(`
      SELECT ${pathsOnly ? 'id, path' : `id, node_id AS nodeId, path, name, size, modified_at AS modifiedAt,
        md5, content_hash AS contentHash, media_type AS mediaType, indexed_at AS indexedAt,
        CASE WHEN name GLOB '._?*' THEN json_extract(metadata_json, '$.appleDouble') END AS appleDouble`}
      FROM files WHERE node_id = ? AND path > ? AND kind = 'file'
        AND (content_hash <> '' OR md5 <> '')
      ORDER BY path LIMIT ?
    `).all(nodeId, after, limit);
  }

  catalogFiles({ nodeId, mediaType, rawTags = null, limit = 0, offset = 0, excludedIds = [] }) {
    if (rawTags?.length === 0) return { total: 0, files: [] };
    const filter = mediaType === 'other' ? 'AND media_type IS NULL' : mediaType ? 'AND media_type = ?' : '';
    const params = filter.includes('?') ? [nodeId, mediaType] : [nodeId];
    const tagFilter = rawTags ? `AND EXISTS (
      SELECT 1 FROM media_tags t WHERE t.file_id = files.id AND t.tag IN (SELECT value FROM json_each(?))
    )` : '';
    const where = `WHERE node_id = ? AND kind = 'file' ${filter} AND id NOT IN (SELECT value FROM json_each(?)) ${tagFilter}`;
    params.push(JSON.stringify(excludedIds));
    if (rawTags) params.push(JSON.stringify(rawTags));
    const { total } = this.db.prepare(`SELECT COUNT(*) AS total FROM files ${where}`).get(...params);
    const files = limit ? this.db.prepare(`
      SELECT id, name, path, node_id AS nodeId, size, modified_at AS modifiedAt, media_type AS mediaType
      FROM files ${where} ORDER BY path LIMIT ? OFFSET ?
    `).all(...params, limit, offset) : [];
    return { total, files };
  }

  cleanupCandidateBatch({ nodeId, category, minBytes, local, excludedIds, after, limit }) {
    const params = [nodeId, after, JSON.stringify(excludedIds)];
    let match;
    let reason;
    if (category === 'large') {
      params.push(minBytes);
      match = 'f.size >= ?';
      reason = "'size'";
    } else if (category === 'quality') {
      match = `m.width > 0 AND m.height > 0 AND (
        (${local ? "f.media_type = 'image' AND MAX(m.width, m.height) < 800" : '0'})
        OR (f.media_type = 'video' AND MIN(m.width, m.height) < 480)
      )`;
      reason = "'resolution'";
    } else {
      const nameMatch = `(
        LOWER(f.name) GLOB 'screenshot*' OR LOWER(f.name) GLOB 'screen shot*'
        OR LOWER(f.name) GLOB 'screen-shot*' OR LOWER(f.name) GLOB 'screen_shot*'
        OR f.name GLOB '截屏*' OR f.name GLOB '截图*' OR f.name GLOB '屏幕快照*'
        OR f.name GLOB '屏幕截图*' OR LOWER(f.name) GLOB 'wx_camera_screenshot*'
      )`;
      match = `f.media_type = 'image' AND (${nameMatch} OR EXISTS (
        SELECT 1 FROM media_tags AS t WHERE t.file_id = f.id AND t.tag = '屏幕截图'
      ))`;
      reason = `CASE WHEN ${nameMatch} THEN 'filename' ELSE 'tag' END`;
    }
    const from = `FROM files AS f ${category === 'quality' ? 'JOIN media_items AS m ON m.file_id = f.id AND m.type = f.media_type' : ''}
      WHERE f.node_id = ? AND f.id > ? AND f.kind = 'file' AND f.id NOT IN (SELECT value FROM json_each(?)) AND (${match})`;
    return this.db.prepare(`
      SELECT f.id, f.name, f.path, f.node_id AS nodeId, f.size, f.modified_at AS modifiedAt, f.indexed_at AS indexedAt,
        f.media_type AS mediaType, ${reason} AS reason
        ${category === 'quality' ? ', m.width, m.height' : ''}
      ${from} ORDER BY f.id LIMIT ?
    `).all(...params, limit);
  }

  searchCatalogText({ nodeId, mediaType, query, location, nodePath, tagOverrides, match, limit, excludedIds }) {
    const filter = mediaType === 'other' ? 'AND f.media_type IS NULL' : mediaType ? 'AND f.media_type = ?' : '';
    const scope = `f.node_id = ? AND f.kind = 'file' ${filter} AND f.id NOT IN (SELECT value FROM json_each(?))`;
    const scopeParams = [...(filter.includes('?') ? [nodeId, mediaType] : [nodeId]), JSON.stringify(excludedIds)];
    const columns = 'f.id, f.name, f.path, f.node_id AS nodeId, f.size, f.modified_at AS modifiedAt, f.media_type AS mediaType';
    const names = this.db.prepare(`
      WITH input AS (SELECT LOWER(?) AS query, REPLACE(LOWER(?), ' / ', '/') AS pathQuery,
        LOWER(?) AS root, LOWER(?) AS nodePath),
      matches AS (
        SELECT ${columns}, CASE
          WHEN LOWER(f.name) = query THEN 4
          WHEN INSTR(LOWER(f.name), query) = 1 THEN 3
          WHEN INSTR(LOWER(f.name), query) > 0 THEN 2
          WHEN INSTR(LOWER(f.path), pathQuery) > 0
            OR (INSTR(pathQuery, '/') > 0 AND INSTR(root || '/' || LOWER(f.path), pathQuery) > 0)
            OR INSTR(nodePath || '/' || LOWER(f.path), pathQuery) > 0 THEN 1
          ELSE 0 END AS strength
        FROM files f CROSS JOIN input WHERE ${scope}
      )
      SELECT * FROM matches WHERE ${match === 'path' ? 'strength = 1' : match === 'filename' ? 'strength > 1' : 'strength > 0'}
      ORDER BY strength DESC, LENGTH(name), id LIMIT ?
    `).all(query, query, (location || '').replace(/\/+$/, ''), (nodePath || '').replaceAll(' / ', '/'), ...scopeParams, limit);
    const tags = mediaType === 'other' ? [] : this.db.prepare(`
      WITH input AS (SELECT LOWER(?) AS query),
      displayed AS (
        SELECT ${columns}, LOWER(CASE WHEN edit.key IS NULL THEN t.tag ELSE edit.value END) AS tag
        FROM files f JOIN media_tags t ON t.file_id = f.id
        LEFT JOIN json_each(?) edit ON edit.key = t.tag
        WHERE ${scope}
      )
      SELECT id, name, path, nodeId, size, modifiedAt, mediaType,
        MAX(CASE WHEN tag = query THEN 2 ELSE 1 END) AS strength
      FROM displayed CROSS JOIN input WHERE INSTR(tag, query) > 0
      GROUP BY id ORDER BY strength DESC, LENGTH(name), id LIMIT ?
    `).all(query, JSON.stringify(Object.fromEntries(tagOverrides)), ...scopeParams, limit);
    return { names, tags };
  }

  catalogModels({ nodeId, mediaType, excludedIds = [] }) {
    return this.db.prepare(`
      SELECT DISTINCT e.model_id AS modelId
      FROM media_embeddings e
      JOIN files f ON f.id = e.file_id
      JOIN media_items m ON m.file_id = f.id
      WHERE f.node_id = ? AND f.kind = 'file' AND (? IS NULL OR m.type = ?)
        AND f.id NOT IN (SELECT value FROM json_each(?))
    `).all(nodeId, mediaType, mediaType, JSON.stringify(excludedIds)).map(({ modelId }) => modelId);
  }

  catalogAnalysis(fileIds, tagOverrides) {
    const rows = new Map(fileIds.map((id) => [id, { clipVectors: 0, clipModels: [], tags: new Set() }]));
    if (!rows.size) return rows;
    const params = [...rows.keys()];
    const placeholders = params.map(() => '?').join(', ');
    for (const { fileId, modelId, vectors } of this.db.prepare(`
      SELECT e.file_id AS fileId, e.model_id AS modelId, COUNT(*) AS vectors
      FROM media_embeddings e LEFT JOIN embedding_models m ON m.model_id = e.model_id
      WHERE e.file_id IN (${placeholders}) AND COALESCE(m.algorithm, 'clip') = 'clip'
      GROUP BY e.file_id, e.model_id ORDER BY e.model_id
    `).all(...params)) {
      const summary = rows.get(fileId);
      summary.clipVectors += vectors;
      summary.clipModels.push(modelId);
    }
    for (const { fileId, tag } of this.db.prepare(`
      SELECT file_id AS fileId, tag FROM media_tags
      WHERE file_id IN (${placeholders}) ORDER BY file_id, score DESC, tag
    `).iterate(...params)) {
      const name = tagOverrides.has(tag) ? tagOverrides.get(tag) : tag;
      if (name !== null) rows.get(fileId).tags.add(name);
    }
    return rows;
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

  getIndexedFileStats(nodeId, rootPath) {
    return indexedFileStats(this.db, nodeId, rootPath);
  }

  nextUnanalyzedMediaType(nodeId, rootPath, photos) {
    return this.unanalyzedMediaTypes(nodeId, rootPath, photos, 1)[0] ?? null;
  }

  unanalyzedMediaTypes(nodeId, rootPath, photos, limit = 2) {
    return this.db.prepare(`
      SELECT DISTINCT f.media_type AS type FROM files f
      WHERE f.node_id = ? AND f.kind = 'file' AND f.media_type IN ('image', 'video')
        AND f.size <= ${MAX_MEDIA_ANALYSIS_BYTES}
        AND (? OR f.path = ? || f.name)
        AND NOT EXISTS (
          SELECT 1 FROM media_embeddings e LEFT JOIN embedding_models m ON m.model_id = e.model_id
          WHERE e.file_id = f.id AND COALESCE(m.algorithm, 'clip') = 'clip'
        )
      ORDER BY f.media_type LIMIT ?
    `).all(nodeId, Number(photos), rootPath ? `${rootPath.replace(/\/+$/, '')}/` : '', limit).map(({ type }) => type);
  }

  saveFileFingerprint(nodeId, fileId, md5, contentHash) {
    this.db.prepare('UPDATE files SET md5 = ?, content_hash = COALESCE(?, content_hash) WHERE node_id = ? AND id = ?')
      .run(md5, contentHash ?? null, nodeId, fileId);
  }

  savePhotoOriginalSize(nodeId, fileId, size) {
    this.db.prepare(`UPDATE files SET size = ?, metadata_json = json_set(metadata_json, '$.sizeKnown', json('true'))
      WHERE node_id = ? AND id = ?`).run(size, nodeId, fileId);
  }

  listDirectFilePage(nodeId, prefix, start, limit, photos) {
    const excluded = !photos && !prefix ? MACOS_VOLUME_METADATA_NAMES : [];
    return this.db.prepare(`
      SELECT * FROM files WHERE node_id = ? AND (? OR path = ? || name)
      ${excluded.length ? `AND LOWER(name) NOT IN (${excluded.map(() => '?').join(',')})` : ''}
      ORDER BY ${photos ? 'modified_at DESC, path' : "(kind = 'directory') DESC, name COLLATE NOCASE, path"}
      LIMIT ? OFFSET ?
    `).all(nodeId, Number(photos), prefix, ...excluded, limit, start).map(rowToFile);
  }

  getNodePanelSummary(nodeId, prefix, photos, tagOverrides) {
    const files = this.db.prepare(`
      SELECT COUNT(*) AS entries, COUNT(CASE WHEN kind = 'file' THEN 1 END) AS files,
        COUNT(CASE WHEN kind = 'directory' THEN 1 END) AS directories,
        COALESCE(SUM(CASE WHEN kind = 'file' THEN size END), 0) AS bytes,
        COUNT(CASE WHEN kind = 'file' AND md5 <> '' THEN 1 END) AS fingerprintedFiles,
        COUNT(CASE WHEN kind = 'file' AND content_hash <> '' THEN 1 END) AS contentHashedFiles,
        COUNT(CASE WHEN kind = 'file' AND media_type IS NOT NULL THEN 1 END) AS mediaFiles
      FROM files WHERE node_id = ?
    `).get(nodeId);
    const embeddings = this.db.prepare(`
      SELECT COUNT(*) AS embeddingVectors, COUNT(DISTINCT e.file_id) AS embeddedFiles
      FROM media_embeddings e JOIN files f ON f.id = e.file_id WHERE f.node_id = ?
    `).get(nodeId);
    const tags = this.db.prepare(`
      WITH overrides AS (SELECT key, value FROM json_each(?)),
        resolved AS (
          SELECT DISTINCT t.file_id, CASE WHEN o.key IS NULL THEN t.tag ELSE o.value END AS name
          FROM media_tags t JOIN files f ON f.id = t.file_id
          LEFT JOIN overrides o ON o.key = t.tag WHERE f.node_id = ?
        )
      SELECT COUNT(*) AS tags, COUNT(DISTINCT file_id) AS classifiedFiles FROM resolved WHERE name IS NOT NULL
    `).get(JSON.stringify(Object.fromEntries(tagOverrides)), nodeId);
    const pendingMediaTypes = this.unanalyzedMediaTypes(nodeId, prefix, photos);
    return { summary: { ...files, ...embeddings, ...tags }, pendingMediaTypes };
  }

  *mediaTagAssignments(nodeId) {
    yield* this.db.prepare(`
      SELECT DISTINCT t.file_id AS fileId, t.tag AS name
      FROM media_tags t JOIN files f ON f.id = t.file_id
      WHERE f.node_id = ? ORDER BY t.file_id
    `).iterate(nodeId);
  }

  getNodeComputeIndex(nodeId, tagOverrides = new Map(), fileIds = null) {
    const models = fileIds ? [] : this.db.prepare(`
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
    const selected = fileIds ? `AND f.id IN (${fileIds.map(() => '?').join(',') || 'NULL'})` : '';
    const params = [nodeId, ...(fileIds || [])];
    const embeddingRows = this.db.prepare(`
      SELECT e.file_id, COUNT(*) vectors, GROUP_CONCAT(DISTINCT e.model_id) model_ids
      FROM media_embeddings e
      JOIN files f ON f.id = e.file_id
      WHERE f.node_id = ? ${selected}
      GROUP BY e.file_id
    `).all(...params);
    const tagRows = this.db.prepare(`
      SELECT t.file_id, t.model_id, t.tag, t.score, t.category
      FROM media_tags t
      JOIN files f ON f.id = t.file_id
      WHERE f.node_id = ? ${selected}
      ORDER BY t.file_id, t.score DESC, t.tag
    `).all(...params);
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

  saveBackgroundTask(task, finished = false) {
    this.db.prepare(`
      INSERT INTO background_tasks (id, state, updated_at, task_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, task_json = excluded.task_json
    `).run(task.id, task.state, task.updatedAt, JSON.stringify(task));
    if (finished) this.db.prepare(`
      DELETE FROM background_tasks WHERE id IN (
        SELECT id FROM background_tasks WHERE state NOT IN ('pending', 'running')
        ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET 300
      )
    `).run();
  }

  listBackgroundTasks(activeOnly = false) {
    return this.db.prepare(activeOnly
      ? "SELECT task_json FROM background_tasks WHERE state IN ('pending', 'running')"
      : 'SELECT task_json FROM background_tasks ORDER BY updated_at DESC, rowid DESC'
    ).all().map(({ task_json }) => json(task_json));
  }

  getBackgroundTask(id) {
    const row = this.db.prepare('SELECT task_json FROM background_tasks WHERE id = ?').get(id);
    return row ? json(row.task_json) : null;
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

  searchMedia({ modelId, vector = null, text = null, limit = 20, nodeId = null, mediaType = null, tagOverrides = new Map(), excludedIds = [] }) {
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
          AND f.id NOT IN (SELECT value FROM json_each(?))
      `).iterate(modelId, nodeId, nodeId, mediaType, mediaType, JSON.stringify(excludedIds));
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
        AND (? IS NULL OR f.node_id = ?) AND (? IS NULL OR m.type = ?)
        AND f.id NOT IN (SELECT value FROM json_each(?))
      GROUP BY t.file_id ORDER BY score DESC LIMIT ?
    `).all(JSON.stringify(Object.fromEntries(tagOverrides)), modelId, pattern, nodeId, nodeId,
      mediaType, mediaType, JSON.stringify(excludedIds), capped).map((row) => ({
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
