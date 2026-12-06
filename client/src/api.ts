import type {
  AnalysisMediaType,
  BaiduConnection,
  CatalogFile,
  CatalogMediaType,
  CatalogPage,
  DuplicateGroup,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  MediaAnalysisStatus,
  MediaAnalyses,
  MediaTagList,
  NodeContent,
  NodeDatabase,
  NodeStatus,
  SyncTask,
} from './types';

const API_BASE = import.meta.env.VITE_API_BASE || '';

export function mediaContentUrl(fileId: string, timestampS?: number) {
  const base = `${API_BASE}/api/media/files/${encodeURIComponent(fileId)}/content`;
  return timestampS == null ? base : `${base}#t=${Math.max(0, timestampS)}`;
}

export function nodeThumbnailUrl(nodeId: string, path: string, providerPath: string | null) {
  if (providerPath) return `${API_BASE}${providerPath}`;
  return `${API_BASE}/api/nodes/${encodeURIComponent(nodeId)}/thumbnail?${new URLSearchParams({ path })}`;
}

export function catalogThumbnailUrl(fileId: string) {
  return `${API_BASE}/api/catalog/files/${encodeURIComponent(fileId)}/thumbnail`;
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
    throw new Error(body.message || `请求失败 (${response.status})`);
  }
  return body as T;
}

export const api = {
  health: () => request<{ ok: boolean; revision: number }>('/health'),
  selectFolder: () =>
    request<{ id: string; name: string; path: string }>('/api/system/select-folder', {
      method: 'POST',
    }),
  graph: () => request<GraphSnapshot>('/api/graph'),
  createNode: (
    node: Pick<GraphNode, 'type'>,
    config: Record<string, string>,
  ) =>
    request<{ node: GraphNode; status: NodeStatus; revision: number }>('/api/nodes', {
      method: 'POST',
      body: JSON.stringify({ node, config }),
    }),
  baiduConnections: () =>
    request<{ connections: BaiduConnection[] }>('/api/baidu/connections'),
  baiduAuthorizationStatus: () =>
    request<{
      configured: boolean;
      callbackOrigin: string | null;
      error: string | null;
    }>('/api/baidu/config'),
  baiduConnection: (id: string) =>
    request<BaiduConnection>(`/api/baidu/connections/${encodeURIComponent(id)}`),
  createBaiduConnection: (config: { appKey: string; secretKey: string } | Record<string, never>) =>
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
  nodeContent: (id: string, path?: string) => {
    const query = path ? `?path=${encodeURIComponent(path)}` : '';
    return request<NodeContent>(`/api/nodes/${encodeURIComponent(id)}/content${query}`);
  },
  nodeDatabase: (id: string) =>
    request<NodeDatabase>(`/api/nodes/${encodeURIComponent(id)}/database`),
  updateNodeDatabase: (id: string) =>
    request<NodeDatabase>(`/api/nodes/${encodeURIComponent(id)}/database`, {
      method: 'PUT',
    }),
  publishNodeIndex: (id: string) =>
    request<NodeDatabase>(`/api/nodes/${encodeURIComponent(id)}/publish-index`, { method: 'POST' }),
  mediaAnalysisStatus: (id: string) =>
    request<{ analyses?: MediaAnalyses; analysis?: MediaAnalysisStatus | null }>(`/api/nodes/${encodeURIComponent(id)}/media-analysis`),
  startMediaAnalysis: (id: string, mediaType: AnalysisMediaType, retry: boolean) =>
    request<{ analysis: MediaAnalysisStatus }>(`/api/nodes/${encodeURIComponent(id)}/media-analysis`, {
      method: 'POST',
      body: JSON.stringify({ mediaType, retry }),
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
  syncTasks: (state?: string) =>
    request<{ tasks: SyncTask[] }>(`/api/sync-tasks${state ? `?state=${state}` : ''}`),
  updateSyncTask: (id: string, patch: Partial<SyncTask>) =>
    request<SyncTask>(`/api/sync-tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  duplicates: () => request<{ groups: DuplicateGroup[] }>('/api/duplicates'),
  refreshDuplicates: () =>
    request<{ groups: DuplicateGroup[] }>('/api/duplicates/refresh', { method: 'POST' }),
  mediaTags: (refresh: boolean, signal: AbortSignal) =>
    request<MediaTagList>(`/api/media/tags${refresh ? '?refresh=true' : ''}`, { signal }),
  editMediaTag: (method: 'POST' | 'PATCH' | 'DELETE', name: string, newName?: string) =>
    request<MediaTagList>('/api/media/tags', { method, body: JSON.stringify({ name, newName }) }),
  catalog: ({ nodeId, mediaType, offset, refresh, signal }: {
    nodeId: string; mediaType: CatalogMediaType | ''; offset: number; refresh: boolean; signal: AbortSignal;
  }) => {
    const params = new URLSearchParams({ offset: String(offset), limit: '40' });
    if (nodeId) params.set('nodeId', nodeId);
    if (mediaType) params.set('mediaType', mediaType);
    if (refresh) params.set('refresh', 'true');
    return request<CatalogPage>(`/api/catalog?${params}`, { signal });
  },
  searchCatalog: (query: string, nodeId: string, mediaType: 'image' | 'video' | null, signal: AbortSignal) =>
    request<{ files: CatalogFile[]; hasAnalyzedMedia: boolean }>('/api/catalog/search', {
      method: 'POST',
      body: JSON.stringify({ query, nodeId: nodeId || null, mediaType }),
      signal,
    }),
};
