export type NodeRole = 'source' | 'sink' | 'both';
export type NodeType = 'folder' | 'baidu' | 'photos';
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

export type DirectoryEntry = {
  id: string;
  location: string;
  name: string;
  path: string;
  parentPath: string;
  label?: string;
  role?: NodeRole;
  enabled?: boolean;
  indexStats?: NodeStatus['indexStats'];
};
export type DirectoryTopology = {
  state: 'running' | 'ready' | 'partial' | 'error';
  entries: DirectoryEntry[];
  error: string | null;
  rootIndexStats?: NodeStatus['indexStats'];
  inventoryErrors?: Record<string, string>;
  inventoryProgress?: {
    phase: 'queued' | 'checking' | 'listing' | 'saving' | 'publishing' | 'done';
    path: string;
    discovered: number;
    completed: number;
    listedFiles: number;
    publishStep?: string;
    activeDirectories?: Record<string, { phase: 'checking' | 'listing' | 'saving'; listedFiles: number }>;
  };
};

export interface NodeStatus {
  id: string;
  type: NodeType;
  name: string;
  role: NodeRole;
  state: string;
  root?: string;
  indexStats?: { files: number; bytes: number; fingerprintedFiles: number; imageFiles: number; videoFiles: number; mediaFiles: number; mediaBytes: number; analysisEligibleFiles?: number; analyzedFiles: number } | null;
  authorized?: boolean;
  authorization?: 'notDetermined' | 'restricted' | 'denied';
  authorizedPaths?: string[];
  configured?: boolean;
  capabilities?: Record<string, boolean>;
  error?: string;
}

export interface BaiduConnection {
  id: string;
  name: string;
  appName: string | null;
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

export type StorageBinding = Pick<GraphNode, 'id' | 'name'> & { path: string };
export type BaiduConnectionEntry = BaiduConnection & { nodes: StorageBinding[] };
export type MountedVolume = { name: string; path: string; nodes: StorageBinding[] };

export interface BackgroundTask {
  id: string;
  type: 'cloud_inventory' | 'inventory' | 'fingerprint' | 'duplicates' | 'cleanup' | 'media_analysis' | 'publish' | 'restore' | 'media_import' | 'transfer' | 'environment';
  state: 'pending' | 'running' | 'completed' | 'partial' | 'failed' | 'interrupted' | 'cancelled' | 'draft';
  nodeId: string | null;
  nodeName: string | null;
  targetNodeId?: string;
  mediaType?: 'image' | 'video';
  cleanupCategory?: CleanupCategory;
  minBytes?: number;
  phase: string | null;
  current: string | null;
  progress: { done: number; total: number | null; unit: string } | null;
  error: string | null;
  execution?: { processId: number; threadId: number };
  clipExecution?: { processId: number; threadId: number | null };
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeEnvironmentStatus {
  variant: string;
  platform?: string;
  customPython?: string | null;
  checking: boolean;
  report: {
    checkedAt: string;
    checks: Record<RuntimeCheckKey, RuntimeCheck> & Partial<Record<RuntimeSetupCheckKey, RuntimeCheck>>;
  } | null;
  task: BackgroundTask | null;
}

export type RuntimeCheckKey = 'python' | 'dependencies' | 'vision' | 'text' | 'tokenizer' | 'inference' | 'ffmpeg' | 'ffprobe';
export type RuntimeSetupCheckKey = 'pythonBootstrap' | 'brew' | 'photosTools';
export type RuntimeCheck = { state: 'ready' | 'missing' | 'error' | 'skipped'; detail: string };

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
export type CatalogMatch = 'filename' | 'path' | 'tag' | 'visual';

export interface CatalogFile {
  id: string;
  nodeId: string;
  nodePath: string;
  sourceType?: 'photos' | 'baidu';
  path: string;
  name: string;
  size: number;
  modifiedAt: string | null;
  mediaType: 'image' | 'video' | null;
  clipVectors: number;
  clipModels: string[];
  tags: string[];
  timestampS?: number;
  matches?: CatalogMatch[];
}

export interface CatalogSearchResult {
  files: CatalogFile[];
  coverage: {
    totalNodes: number;
    fileNodes: number;
    visualNodes: number;
    visualUnavailable: boolean;
  };
}

export interface CatalogPage {
  files: CatalogFile[];
  total: number;
  nodes: { id: string; name: string; status: 'indexed' | 'unindexed' | 'unavailable' }[];
}

export type CleanupCategory = 'quality' | 'screenshots' | 'large';

export interface CleanupDeleteTarget {
  id: string;
  nodeId: string;
  name: string;
  path: string;
  deleteVersion: string;
  deleteUnavailable: string | null;
  canReveal: boolean;
}

export interface CleanupFile extends CatalogFile, CleanupDeleteTarget {
  reason: 'size' | 'resolution' | 'filename' | 'tag';
  width?: number;
  height?: number;
}

export interface CleanupPage extends CatalogPage {
  checkedAt: string | null;
  offset: number;
  files: CleanupFile[];
  nodes: (CatalogPage['nodes'][number] & { nodePath?: string })[];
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
  analysisEligible?: boolean;
  thumbnailUrl: string | null;
}

export interface NodeContent {
  nodeId: string;
  root: string;
  path: string;
  start: number;
  nextStart: number | null;
  cached?: boolean;
  entries: NodeContentEntry[];
  inventoryNodeId: string;
  inventoryTaskId?: string;
  inventory?: NodeDatabase;
  inventoryError?: string;
}

export interface NodeDatabase {
  nodeId: string;
  exists: boolean;
  indexStats: NodeStatus['indexStats'];
  scanId: string | null;
  updatedAt: string | null;
  pendingMediaTypes?: AnalysisMediaType[];
  cloudSync: 'pending' | 'error' | null;
  cloudSyncReadiness: 'inventory' | 'md5' | 'media' | 'ready' | null;
  cloudSyncError: {
    step: string;
    message: string;
    code: string | null;
    errno: number | null;
    httpStatus: number | null;
  } | null;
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
    analysisEligible: boolean;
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
  phase: 'waiting' | 'downloading' | 'analyzing' | 'publishing' | null;
  current: string | null;
  total: number;
  succeeded: number;
  failures: Array<{ id: string; path: string; message: string }>;
  error: string | null;
}

export interface DuplicateCheckResult {
  snapshotId: string;
  mediaType: CatalogMediaType | null;
  nodeId: string | null;
  checkedAt: string;
  groups: DuplicateGroup[];
  checkedCount: number;
  totalGroups: number;
  totalFiles: number;
  reclaimable: number;
  offset: number;
  pageSize: number;
  groupPageSize: number;
}

export interface DuplicateNode {
  id: string;
  name: string;
  nodePath: string;
}

export interface DuplicateGroup {
  id: string;
  algorithm: string;
  digest: string;
  size: number;
  totalFiles: number;
  offset: number;
  cleanupUnavailable: string | null;
  files: (CleanupDeleteTarget & Pick<FileEntry, 'modifiedAt' | 'mediaType' | 'indexedAt'> & { nodeName: string | null; nodePath: string | null })[];
}

export interface DuplicateCleanupResult {
  deletedCount: number;
  remainingCount: number;
  stopped: { nodeName: string | null; path: string; message: string } | null;
  page: DuplicateCheckResult;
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
