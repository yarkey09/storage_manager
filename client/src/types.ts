export type NodeRole = 'source' | 'sink' | 'both';
export type NodeType = 'folder' | 'baidu';
export type MediaTag = { name: string; fileCount: number };
export type MediaTagList = { tags: MediaTag[]; unavailableNodes: number };

export interface GraphNode {
  id: string;
  type: NodeType;
  name: string;
  role: NodeRole;
  enabled: boolean;
  metadata: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  sourceId: string;
  targetId: string;
  enabled: boolean;
  policy: {
    mode: string;
    duplicate: string;
    conflict: string;
    overwrite: boolean;
    delete: boolean;
  };
  metadata: Record<string, unknown>;
}

export interface GraphSnapshot {
  revision: number;
  allowedTypes: NodeType[];
  allowCycles: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface NodeStatus {
  id: string;
  type: NodeType;
  name: string;
  role: NodeRole;
  state: string;
  root?: string;
  indexStats?: { files: number; bytes: number } | null;
  authorized?: boolean;
  authorizedPaths?: string[];
  configured?: boolean;
  capabilities?: Record<string, boolean>;
  error?: string;
}

export interface BaiduConnection {
  id: string;
  name: string;
  state: 'configured' | 'authorizing' | 'authorized' | 'expired' | 'error';
  appKeyHint: string;
  redirectUri: string;
  scope: string;
  authorizedPaths: string[];
  tokenExpiresAt: number | null;
  hasRefreshToken: boolean;
  requiresNewAuthorization: boolean;
  authError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyncTask {
  id: string;
  edgeId: string | null;
  sourceNodeId: string;
  targetNodeId: string;
  sourcePath: string | null;
  targetPath: string | null;
  state: string;
  progress: Record<string, number>;
  error: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface FileEntry {
  id: string;
  nodeId: string;
  path: string;
  name: string;
  kind: string;
  size: number;
  modifiedAt: string | null;
  md5: string | null;
  contentHash: string | null;
  mediaType: 'image' | 'video' | null;
  metadata: Record<string, unknown>;
  indexedAt: string;
}

export type CatalogMediaType = 'image' | 'video' | 'other';

export interface CatalogFile {
  id: string;
  nodeId: string;
  path: string;
  name: string;
  size: number;
  modifiedAt: string | null;
  mediaType: 'image' | 'video' | null;
  timestampS?: number;
}

export interface CatalogPage {
  files: CatalogFile[];
  total: number;
  nodes: { id: string; name: string; status: 'indexed' | 'unindexed' | 'unavailable' }[];
}

export interface NodeContentEntry {
  id?: string | null;
  path: string;
  name: string;
  kind: string;
  size: number;
  modifiedAt: string | null;
  md5?: string | null;
  mediaType: 'image' | 'video' | null;
  thumbnailUrl: string | null;
}

export interface NodeContent {
  nodeId: string;
  root: string;
  path: string;
  hasMore: boolean;
  entries: NodeContentEntry[];
}

export interface NodeDatabase {
  nodeId: string;
  exists: boolean;
  scanId: string | null;
  updatedAt: string | null;
  cloudSync: 'pending' | 'error' | null;
  summary: {
    entries: number;
    files: number;
    directories: number;
    bytes: number;
    fingerprintedFiles: number;
    contentHashedFiles: number;
    mediaFiles: number;
    embeddedFiles: number;
    embeddingVectors: number;
    classifiedFiles: number;
    tags: number;
  };
  models: Array<{
    id: string;
    algorithm: 'clip';
    dim: number;
    vectors: number;
    files: number;
  }>;
  files: Array<FileEntry & {
    index: {
      clipModels: string[];
      clipVectors: number;
      tags: Array<{
        modelId: string;
        name: string;
        score: number;
        category: string | null;
      }>;
    };
  }>;
}

export type AnalysisMediaType = 'image' | 'video';
export type MediaAnalyses = Record<AnalysisMediaType, MediaAnalysisStatus | null>;

export interface MediaAnalysisStatus {
  state: 'running' | 'completed' | 'interrupted';
  phase: 'downloading' | 'analyzing' | 'publishing' | null;
  current: string | null;
  total: number;
  succeeded: number;
  failures: Array<{ id: string; path: string; message: string }>;
  error: string | null;
}

export interface DuplicateGroup {
  id: string;
  algorithm: string;
  digest: string;
  size: number;
  files: FileEntry[];
}

export interface MediaResult {
  fileId: string;
  nodeId: string;
  path: string;
  name: string;
  type: 'image' | 'video';
  score: number;
  frameIndex?: number;
  timestampS?: number;
  metadata: Record<string, unknown>;
}
