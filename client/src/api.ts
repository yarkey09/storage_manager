import type {
  AnalysisMediaType,
  BaiduConnection,
  BaiduConnectionEntry,
  CatalogMediaType,
  CatalogMatch,
  CatalogPage,
  CatalogSearchResult,
  CleanupCategory,
  CleanupPage,
  DuplicateCheckResult,
  DuplicateCleanupResult,
  DuplicateGroup,
  DuplicateNode,
  DirectoryTopology,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  MediaAnalysisStatus,
  MediaAnalyses,
  MediaTagList,
  MountedVolume,
  NodeContent,
  NodeDatabase,
  NodeStatus,
  BackgroundTask,
  RuntimeEnvironmentStatus,
  SyncTask,
} from './types';

const API_BASE = import.meta.env.VITE_API_BASE || '';

export function mediaContentUrl(fileId: string, timestampS?: number, retry: boolean | number = false, original = false) {
  const query = new URLSearchParams();
  if (retry) query.set('retry', String(Number(retry)));
  if (original) query.set('quality', 'original');
  const base = `${API_BASE}/api/media/files/${encodeURIComponent(fileId)}/content${query.size ? `?${query}` : ''}`;
  return timestampS == null ? base : `${base}#t=${Math.max(0, timestampS)}`;
}

export function nodeThumbnailUrl(nodeId: string, path: string, providerPath: string | null) {
  if (providerPath) return `${API_BASE}${providerPath}`;
  return `${API_BASE}/api/nodes/${encodeURIComponent(nodeId)}/thumbnail?${new URLSearchParams({ path })}`;
}

export function catalogThumbnailUrl(fileId: string) {
  return `${API_BASE}/api/catalog/files/${encodeURIComponent(fileId)}/thumbnail`;
}

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

export interface BaiduAuthorizationStatus {
  configured: boolean;
  callbackOrigin: string | null;
  defaultAppName: string | null;
  error: string | null;
  tunnel: { running: boolean; url: string | null };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiRequestError(body.message || `请求失败 (${response.status})`, response.status, body.error);
  }
  return body as T;
}

export const api = {
  health: () => request<{ ok: boolean; revision: number }>('/health'),
  selectFolder: () =>
    request<{ id: string; name: string; path: string }>('/api/system/select-folder', {
      method: 'POST',
    }),
  systemPhotos: (authorize = false) =>
    request<NodeStatus>('/api/system/photos', authorize ? { method: 'POST' } : undefined),
  graph: () => request<GraphSnapshot>('/api/graph'),
  directoryTopologies: (signal?: AbortSignal) =>
    request<{ directories: Record<string, DirectoryTopology>; analysisRunning: boolean }>('/api/graph/directories', { signal }),
  discoverDirectories: (id: string) =>
    request<{ directories: Record<string, DirectoryTopology> }>(`/api/nodes/${encodeURIComponent(id)}/directories`, {
      method: 'POST',
    }),
  createNode: (
    node: Pick<GraphNode, 'type'>,
    config: Record<string, string>,
  ) =>
    request<{ node: GraphNode; status: NodeStatus; revision: number }>('/api/nodes', {
      method: 'POST',
      body: JSON.stringify({ node, config }),
    }),
  baiduConnections: () =>
    request<{ connections: BaiduConnectionEntry[] }>('/api/baidu/connections'),
  mountedVolumes: () =>
    request<{ supported: boolean; volumes: MountedVolume[] }>('/api/system/volumes'),
  runtimeEnvironmentStatus: () =>
    request<RuntimeEnvironmentStatus>('/api/system/runtime-environment'),
  checkRuntimeEnvironment: () =>
    request<RuntimeEnvironmentStatus>('/api/system/runtime-environment/check', { method: 'POST' }),
  installRuntimeEnvironment: () =>
    request<RuntimeEnvironmentStatus>('/api/system/runtime-environment/install', { method: 'POST' }),
  baiduAuthorizationStatus: () =>
    request<BaiduAuthorizationStatus>('/api/baidu/config'),
  startBaiduCallbackTunnel: () =>
    request<BaiduAuthorizationStatus>('/api/baidu/oauth/tunnel', { method: 'POST' }),
  installBaiduCallbackTunnel: () =>
    request<{ installed: boolean }>('/api/baidu/oauth/tunnel/install', { method: 'POST' }),
  deleteBaiduConnection: (id: string) =>
    request<{ deleted: boolean }>(`/api/baidu/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setBaiduConnectionAppName: (id: string, appName: string) =>
    request<BaiduConnection>(`/api/baidu/connections/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ appName }),
    }),
  createBaiduConnection: (config: { appName: string; appKey: string; secretKey: string } | Record<string, never>) =>
    request<{
      connection: BaiduConnection;
      authorization: { url: string; redirectUri: string; scope: string };
    }>('/api/baidu/connections', {
      method: 'POST',
      body: JSON.stringify(config),
    }),
  restartBaiduAuthorization: (id: string) =>
    request<{
      connection: BaiduConnection;
      authorization: { url: string; redirectUri: string; scope: string };
    }>(`/api/baidu/connections/${encodeURIComponent(id)}/begin-auth`, {
      method: 'POST',
    }),
  updateNode: (id: string, patch: Partial<GraphNode>) =>
    request<{ node: GraphNode; revision: number }>(`/api/graph/nodes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteNode: (id: string) =>
    request(`/api/graph/nodes/${encodeURIComponent(id)}?cascade=true`, { method: 'DELETE' }),
  createEdge: (edge: Pick<GraphEdge, 'sourceId' | 'targetId'>) =>
    request<{ edge: GraphEdge; task: SyncTask; revision: number }>('/api/graph/edges', {
      method: 'POST',
      body: JSON.stringify(edge),
    }),
  deleteEdge: (id: string) =>
    request(`/api/graph/edges/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  nodeStatus: (id: string) =>
    request<NodeStatus>(`/api/nodes/${encodeURIComponent(id)}/status`),
  nodeContent: async (id: string, path: string | undefined, start: number, save: boolean, cached: boolean) => {
    const query = new URLSearchParams({ start: String(start), ...(path ? { path } : {}), ...(cached ? { cached: '1' } : {}) });
    const content = await request<NodeContent>(`/api/nodes/${encodeURIComponent(id)}/content?${query}`, {
      method: save ? 'POST' : 'GET', signal: AbortSignal.timeout(25_000),
    });
    // The development client can reload before a running calculate server is restarted.
    if (content.start === undefined) return {
      ...content, start: 0, nextStart: null, inventoryNodeId: content.inventory?.nodeId ?? id,
    };
    return content;
  },
  nodeContentIndex: (id: string, paths: string[], signal?: AbortSignal) =>
    request<NodeDatabase>(`/api/nodes/${encodeURIComponent(id)}/content-index`, {
      method: 'POST', body: JSON.stringify({ paths }), signal,
    }),
  updateNodeDatabase: (id: string) =>
    request<{ ok: true }>(`/api/nodes/${encodeURIComponent(id)}/database?compact=1`, {
      method: 'PUT',
    }),
  publishNodeIndex: (id: string) =>
    request<{ ok: true }>(`/api/nodes/${encodeURIComponent(id)}/publish-index?compact=1`, { method: 'POST' }),
  mediaAnalysisStatus: (id: string) =>
    request<{ analyses?: MediaAnalyses; analysis?: MediaAnalysisStatus | null }>(`/api/nodes/${encodeURIComponent(id)}/media-analysis`),
  startPendingMediaAnalysis: (id: string) =>
    request<{ started: AnalysisMediaType[] }>(`/api/nodes/${encodeURIComponent(id)}/media-analysis`, {
      method: 'POST',
      body: JSON.stringify({ pending: true }),
    }),
  startMediaAnalysis: (id: string, mediaType: AnalysisMediaType, retry: boolean, downloadPhotosOriginal = false) =>
    request<{ analysis: MediaAnalysisStatus }>(`/api/nodes/${encodeURIComponent(id)}/media-analysis`, {
      method: 'POST',
      body: JSON.stringify({ mediaType, retry, downloadPhotosOriginal }),
    }),
  downloadPhotosPreview: (fileId: string, original = false, signal?: AbortSignal) =>
    request<{ ready: boolean }>(`/api/media/files/${encodeURIComponent(fileId)}/content`, {
      method: 'POST',
      body: JSON.stringify({ downloadPhotosOriginal: true, original }),
      signal,
    }),
  configureNode: (id: string, config: Record<string, string>) =>
    request<NodeStatus>(`/api/nodes/${encodeURIComponent(id)}/config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  scanNode: (id: string) =>
    request<{ nodeId: string; count: number }>(`/api/nodes/${encodeURIComponent(id)}/scan`, {
      method: 'POST',
    }),
  backgroundTasks: (signal?: AbortSignal) =>
    request<{ tasks: BackgroundTask[] }>('/api/background-tasks', { signal }),
  syncTasks: (state?: string) =>
    request<{ tasks: SyncTask[] }>(`/api/sync-tasks${state ? `?state=${state}` : ''}`),
  updateSyncTask: (id: string, patch: Partial<SyncTask>) =>
    request<SyncTask>(`/api/sync-tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  duplicateNodes: (signal: AbortSignal) =>
    request<{ nodes: DuplicateNode[] }>('/api/duplicates/nodes', { signal }),
  cleanupCheck: (category: CleanupCategory | 'duplicates', nodeId: string, minBytes: number, start: boolean, signal?: AbortSignal) =>
    request<{ task: BackgroundTask | null }>(`/api/cleanup/check?${new URLSearchParams({ category, nodeId, minBytes: String(minBytes) })}`,
      { method: start ? 'POST' : 'GET', signal }),
  cachedDuplicates: (nodeId: string, mediaType: CatalogMediaType | null, signal?: AbortSignal) =>
    request<DuplicateCheckResult | null>(`/api/duplicates/pages?${new URLSearchParams({ nodeId, ...(mediaType ? { mediaType } : {}) })}`, { signal }),
  duplicatePage: (snapshot: string, offset: number, mediaType: CatalogMediaType | null) =>
    request<DuplicateCheckResult>(`/api/duplicates/pages?${new URLSearchParams({ snapshot, offset: String(offset), ...(mediaType ? { mediaType } : {}) })}`),
  duplicateGroupPage: (snapshot: string, group: string, offset: number) =>
    request<DuplicateGroup>(`/api/duplicates/pages?${new URLSearchParams({ snapshot, group, offset: String(offset) })}`),
  keepDuplicateBase: (snapshotId: string, groupId: string, baseId: string, copyCount: number, offset: number, mediaType: CatalogMediaType | null) =>
    request<DuplicateCleanupResult>('/api/duplicates/keep-base', {
      method: 'POST', body: JSON.stringify({ confirmed: true, snapshotId, groupId, baseId, copyCount, offset, mediaType }),
    }),
  deleteCleanupFile: (nodeId: string, fileId: string, version: string, context?: { snapshotId: string; groupId: string }) =>
    request<{ warning: string | null }>('/api/cleanup/delete-file', {
      method: 'POST', body: JSON.stringify({ confirmed: true, nodeId, fileId, version, ...context }),
    }),
  revealCleanupFile: (nodeId: string, fileId: string) =>
    request<{ ok: boolean }>('/api/cleanup/reveal-file', {
      method: 'POST', body: JSON.stringify({ nodeId, fileId }),
    }),
  cleanup: (category: CleanupCategory, nodeId: string, minBytes: number, offset: number, limit: number, signal: AbortSignal) =>
    request<CleanupPage>(`/api/cleanup?${new URLSearchParams({
      category, nodeId, minBytes: String(minBytes), offset: String(offset), limit: String(limit),
    })}`, { signal }),
  mediaTags: (refresh: boolean, signal: AbortSignal) =>
    request<MediaTagList>(`/api/media/tags${refresh ? '?refresh=true' : ''}`, { signal }),
  editMediaTag: (method: 'POST' | 'PATCH' | 'DELETE', name: string, newName?: string) =>
    request<MediaTagList>('/api/media/tags', { method, body: JSON.stringify({ name, newName }) }),
  categoryFiles: (tag: string, offset: number, limit: number, signal: AbortSignal) =>
    request<CatalogPage>(`/api/catalog?${new URLSearchParams({ tag, offset: String(offset), limit: String(limit) })}`, { signal }),
  catalog: ({ nodeId, mediaType, offset, refresh, signal }: {
    nodeId: string; mediaType: CatalogMediaType | ''; offset: number; refresh: boolean; signal: AbortSignal;
  }) => {
    const params = new URLSearchParams({ offset: String(offset), limit: '40' });
    if (nodeId) params.set('nodeId', nodeId);
    if (mediaType) params.set('mediaType', mediaType);
    if (refresh) params.set('refresh', 'true');
    return request<CatalogPage>(`/api/catalog?${params}`, { signal });
  },
  searchCatalog: (query: string, nodeId: string, mediaType: CatalogMediaType | null, match: CatalogMatch | null, signal: AbortSignal) =>
    request<CatalogSearchResult>('/api/catalog/search', {
      method: 'POST',
      body: JSON.stringify({ query, nodeId: nodeId || null, mediaType, match }),
      signal,
    }),
};
