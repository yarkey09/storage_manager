import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  ControlButton,
  EdgeLabelRenderer,
  getBezierPath,
  getViewportForBounds,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowInstance,
  type XYPosition,
} from '@xyflow/react';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  Clock3,
  Copy,
  Crosshair,
  Database,
  Expand,
  File,
  FileImage,
  Film,
  Folder,
  Images,
  GitBranch,
  HardDrive,
  KeyRound,
  LayoutGrid,
  Layers3,
  LoaderCircle,
  ListCollapse,
  List,
  Menu,
  Minus,
  Network,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Tags,
  Trash2,
  X,
} from 'lucide-react';
import {
  FormEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { api, ApiRequestError, catalogThumbnailUrl, nodeThumbnailUrl } from './api';
import { AuthorizationWorkspace } from './AuthorizationWorkspace';
import { CatalogWorkspace, FileDetails } from './CatalogWorkspace';
import { CleanupDeleteButton, CleanupDeleteDialog, CleanupRevealButton, CleanupWorkspace, type CleanupTab } from './CleanupWorkspace';
import { cleanupCategoryNames, CleanupCheckProgress, useCleanupCheck } from './cleanup-check';
import { WorkspacePagination, WorkspaceState } from './workspace-ui';
import { GraphNodeSearch } from './GraphNodeSearch';
import { MediaTagsWorkspace } from './MediaTagsWorkspace';
import baiduNetdiskLogo from './assets/baidu-netdisk.png';
import type {
  BaiduConnection,
  BackgroundTask,
  CatalogFile,
  DirectoryEntry,
  DirectoryTopology,
  DuplicateCheckResult,
  CatalogMediaType,
  DuplicateGroup,
  DuplicateNode,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  MediaAnalyses,
  MediaAnalysisStatus,
  MountedVolume,
  NodeContent,
  NodeContentEntry,
  NodeDatabase,
  NodeRole,
  NodeStatus,
  NodeType,
  SyncTask,
} from './types';

type ViewId = 'graph' | 'files' | 'cleanup' | 'tags' | 'tasks' | 'authorization';
const TASK_FILTERS = [['all', '全部'], ['active', '进行中'], ['completed', '已完成'], ['issues', '有异常'], ['draft', '草稿']] as const;
type TaskFilter = typeof TASK_FILTERS[number][0];

function matchesTaskFilter(task: BackgroundTask, filter: TaskFilter) {
  if (filter === 'all') return true;
  if (filter === 'active') return task.type !== 'transfer' && ['running', 'pending'].includes(task.state);
  if (filter === 'issues') return ['failed', 'partial', 'interrupted'].includes(task.state);
  return filter === task.state;
}
type Notice = { kind: 'success' | 'error'; message: string } | null;

const EMPTY_GRAPH: GraphSnapshot = {
  revision: 0,
  allowedTypes: ['folder', 'baidu', 'photos'],
  allowCycles: false,
  nodes: [],
  edges: [],
};

const VIEW_META = {
  graph: { label: '节点图', icon: Network, title: '节点拓扑', detail: '管理存储入口与数据流向' },
  tasks: { label: '后台任务', icon: Activity, title: '后台任务', detail: '查看正在执行的操作和最近的结果' },
  cleanup: { label: '存储清理', icon: HardDrive, title: '存储清理', detail: '查找可清理的文件' },
  files: { label: '全局搜索', icon: Database, title: '全局搜索', detail: '跨节点浏览与搜索' },
  tags: { label: '智能分类', icon: Tags, title: '智能分类', detail: '按类别浏览各节点的图片和视频' },
  authorization: { label: '设置', icon: KeyRound, title: '设置', detail: '管理外部存储接入与本机运行环境' },
} satisfies Record<ViewId, { label: string; icon: typeof Network; title: string; detail: string }>;

function viewFromLocation(): ViewId {
  const id = window.location.hash.replace(/^#\/?/, '');
  if (id === 'duplicates') return 'cleanup';
  if (id === 'sync') return 'tasks';
  return Object.hasOwn(VIEW_META, id) ? id as ViewId : id === 'media' ? 'files' : 'graph';
}

function formatBytes(bytes: number) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

const shortDateTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function formatTime(value: string | null) {
  return value ? shortDateTime.format(new Date(value)) : '—';
}

function stateLabel(state: string) {
  return ({
    ready: '连接正常',
    draft: '草稿',
    cancelled: '已取消',
    pending: '待执行',
    running: '执行中',
    completed: '已完成',
    partial: '部分完成',
    interrupted: '已中断',
    failed: '失败',
    unconfigured: '待配置',
    unauthorized: '待授权',
    directory_unauthorized: '目录未授权',
    expired: '已过期',
    offline: '离线',
    disabled: '已停用',
    error: '连接异常',
    unknown: '状态未知',
  } as Record<string, string>)[state] || state;
}

function roleLabel(role: NodeRole) {
  return ({ source: '输入', sink: '输出', both: '双向' })[role];
}

function ProviderIcon({ type, size = 18 }: { type: NodeType; size?: number }) {
  if (type === 'photos') return <Images size={size} aria-hidden="true" />;
  return type === 'baidu'
    ? <img className="provider-logo" src={baiduNetdiskLogo} width={size} height={size} alt="" />
    : <Folder size={size} aria-hidden="true" />;
}

const providerNames: Record<NodeType, string> = { folder: '文件夹', baidu: '百度网盘', photos: '系统图库' };

type ListingStats = { files: number; imageFiles: number; videoFiles: number; mediaBytes: number; analysisEligibleFiles: number };

function nodeMediaState(index: NodeStatus['indexStats'], listing?: ListingStats) {
  if (index?.mediaFiles != null && index.analyzedFiles != null) {
    return { kind: 'saved' as const, mediaCount: index.analysisEligibleFiles ?? index.mediaFiles, analyzed: index.analyzedFiles };
  }
  if (listing) return { kind: 'listed' as const, mediaCount: listing.analysisEligibleFiles };
  return { kind: 'unknown' as const };
}

type StorageNodeData = {
  node: GraphNode;
  baiduAppName?: string | null;
  status?: NodeStatus;
  connections?: { incoming: number; outgoing: number };
  directory?: DirectoryEntry;
  directoryRootId?: string;
  inventory?: string;
  inventoryDetail?: string;
  inventoryError?: string | null;
  inventoryWaiting?: boolean;
  taskStatus: CardTaskStatus;
  analysisAction?: { starting: boolean; start: () => void };
  listingStats?: ListingStats;
  indexStats?: NodeStatus['indexStats'];
};

type CardTaskStatus = {
  tone: 'running' | 'pending' | 'failed' | 'partial' | 'completed' | 'idle';
  text: string;
  filterLabel?: string;
  detail?: string;
  more?: number;
};

const isInventoryTask = (task: BackgroundTask) => task.type === 'inventory' || task.type === 'cloud_inventory';

function cardTaskStatus(tasks: BackgroundTask[], inventory: ReturnType<typeof inventoryActivity>, {
  enabled, known, media, inventoryName,
}: { enabled: boolean; known: boolean; media: ReturnType<typeof nodeMediaState>; inventoryName: string }): CardTaskStatus {
  if (!enabled) return { tone: 'idle', text: '节点已停用' };
  const outstanding: CardTaskStatus[] = [];
  const labels = { running: '执行中', pending: '等待中', failed: '失败', partial: '部分完成', interrupted: '已中断' };
  for (const task of tasks) {
    if (task.state === 'completed' || task.state === 'draft' || task.state === 'cancelled') continue;
    if (task.type === 'media_analysis' && media.kind === 'saved' && media.analyzed >= media.mediaCount
      && task.state !== 'running' && task.state !== 'pending') continue;
    if (isInventoryTask(task) && ['failed', 'partial', 'interrupted'].includes(task.state)) {
      if (inventory.error) continue;
      if (media.kind === 'saved') {
        outstanding.push({ tone: 'partial', text: '使用已保存清单',
          detail: [task.state === 'interrupted' ? '上次刷新已中断' : '上次刷新未完成', task.error].filter(Boolean).join('：') });
        continue;
      }
    }
    const name = task.mediaType === 'image' ? '分析图片（CLIP 与标签）'
      : task.mediaType === 'video' ? '分析视频（CLIP 与标签）'
        : isInventoryTask(task) ? inventoryName : taskTitles[task.type];
    outstanding.push({
      tone: task.state === 'interrupted' ? 'partial' : task.state,
      text: `${name} · ${labels[task.state]}`,
      filterLabel: task.mediaType ? `分析${task.mediaType === 'image' ? '图片' : '视频'} · ${labels[task.state]}` : undefined,
      detail: [task.error || task.phase, task.current].filter(Boolean).join(' · '),
    });
  }
  const inventoryTracked = tasks.some((task) => isInventoryTask(task)
    && (task.state === 'running' || task.state === 'pending'));
  if (!inventoryTracked && inventory.tone) {
    const suffix = inventory.tone === 'running' ? '执行中' : inventory.tone === 'pending' ? '等待中' : '失败';
    const name = media.kind === 'listed' && inventory.tone === 'pending' ? '保存清单' : inventoryName;
    outstanding.push({ tone: inventory.usingSaved ? 'partial' : inventory.tone,
      text: inventory.usingSaved ? '使用已保存清单' : `${name} · ${suffix}`,
      detail: inventory.usingSaved ? [inventory.detail, inventory.error].filter(Boolean).join('：') : inventory.error || inventory.text });
  }
  const priority = { failed: 0, partial: 1, running: 2, pending: 3, completed: 4, idle: 5 };
  outstanding.sort((a, b) => priority[a.tone] - priority[b.tone]);
  if (outstanding.length) return {
    ...outstanding[0], more: outstanding.length - 1,
    detail: outstanding.map((task) => [task.text, task.detail].filter(Boolean).join('：')).join('\n'),
  };
  if (!known) return { tone: 'idle', text: '任务状态待更新' };
  if (media.kind === 'unknown') return { tone: 'idle', text: '未获取清单' };
  if (media.kind === 'listed') return {
    tone: 'pending', text: '清单未保存',
    detail: '图片与视频数量来自实时目录。',
  };
  if (media.mediaCount === 0) return {
    tone: 'completed', text: '无需媒体分析', detail: '文件清单已获取，当前目录没有可分析的图片或视频。',
  };
  const remaining = media.mediaCount - media.analyzed;
  if (remaining > 0) return {
    tone: 'pending', text: `CLIP 与标签 · ${remaining.toLocaleString('zh-CN')} 个待分析`,
    filterLabel: 'CLIP 与标签待分析',
    detail: '仍有图片或视频未分析，可在节点详情手动启动分析。',
  };
  return {
    tone: 'completed', text: '任务完成',
    detail: '当前可分析的图片和视频均已分析。',
  };
}

function canStartCardAnalysis(data: StorageNodeData, tasks: BackgroundTask[], known: boolean) {
  const media = nodeMediaState(data.indexStats);
  return known && data.node.enabled && data.status?.state === 'ready'
    && media.kind === 'saved' && media.analyzed < media.mediaCount
    && !tasks.some((task) => task.state === 'running' || task.state === 'pending');
}

type DirectoryToggle = {
  label: string;
  expanded: boolean;
  count?: number;
  discovering?: boolean;
  error?: string | null;
  retry?: boolean;
  activate: () => void;
};

type CanvasNode = Node<StorageNodeData>;
type CanvasNodeChange = NodeChange<CanvasNode>;
type NodeMotion = { position: XYPosition; dragging?: boolean };

const NODE_CARD_WIDTH = 624;
const NODE_CARD_HEIGHT = NODE_CARD_WIDTH * 3 / 4;
const NODE_CARD_GAP = 48;
const DIRECTORY_CARD_WIDTH = NODE_CARD_WIDTH;
const DIRECTORY_CARD_HEIGHT = 128;
const DIRECTORY_COLUMN_GAP = 112;
const DIRECTORY_BRANCH_GAP = 46;
const DENSE_DIRECTORY_THRESHOLD = 10;
const DENSE_DIRECTORY_GAP = 16;
const DIRECTORY_STEM = 60;
const DIRECTORY_TOGGLE_OFFSET = DIRECTORY_STEM * 2 / 3;
const DIRECTORY_TOGGLE_CLEARANCE = 90;
const DIRECTORY_HANDLE_TOP = 0.66;
const DIRECTORY_HANDLE_STYLE = { top: `${DIRECTORY_HANDLE_TOP * 100}%` };
const ROLE_ORDER: Record<NodeRole, number> = { source: 0, both: 1, sink: 2 };
const compareGraphNodes = (a: GraphNode, b: GraphNode) =>
  ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.id.localeCompare(b.id);
const directoryId = (nodeId: string, path: string) => `dir/${nodeId}/${path}`;
const inventoryPhaseLabels = {
  queued: '目录清单排队中',
  checking: '正在检查目录连接',
  listing: '正在读取目录清单',
  saving: '正在保存目录清单',
  publishing: '正在回传节点数据库',
  done: '目录清单读取完成',
};

function inventoryActivity(tree?: DirectoryTopology, path?: string, hasStats = false, hasListing = false, photos = false): {
  text?: string; detail?: string; error?: string | null; waiting?: boolean; usingSaved?: boolean; tone?: 'pending' | 'running' | 'failed';
} {
  if (!tree) return {};
  const progress = tree.inventoryProgress;
  const step = progress?.publishStep || (progress ? inventoryPhaseLabels[progress.phase] : '');
  const ownError = tree.inventoryErrors?.[path ?? ''];
  const error = path === undefined ? ownError || tree.error : ownError;
  const failedRefresh = (message: string, cause: string) => hasStats
    ? { text: '使用已保存清单', detail: '上次刷新未完成', error: cause, usingSaved: true, tone: 'failed' as const }
    : { text: message, error: cause, tone: 'failed' as const };
  if (photos) {
    if (tree.state === 'running') {
      const saving = progress?.phase === 'saving';
      return {
        text: saving ? '保存图库清单' : '正在读取系统图库', waiting: true, tone: 'running',
        detail: saving ? `已读取 ${progress.listedFiles.toLocaleString('zh-CN')} 个文件` : undefined,
      };
    }
    return error ? failedRefresh('图库清单读取失败', error) : {};
  }
  if (path !== undefined) {
    const activity = progress?.activeDirectories ? progress.activeDirectories[path]
      : progress?.path === path && !['queued', 'checking'].includes(progress.phase) ? progress : undefined;
    if (tree.state === 'running' && activity) {
      return { text: inventoryPhaseLabels[activity.phase], tone: 'running',
        detail: `已读取 ${activity.listedFiles.toLocaleString('zh-CN')} 个直属文件` };
    }
    if (error) return failedRefresh('清单读取失败', error);
    if (tree.state === 'running' && !hasStats) return { text: hasListing ? '清单未保存' : '等待目录统计', tone: 'pending' };
    return {};
  }
  const failed = Object.keys(tree.inventoryErrors ?? {}).length;
  if (tree.state === 'running') {
    if (!progress) return { text: '正在读取目录清单', waiting: true, tone: 'running' };
    const counts = `本轮已完成 ${progress.completed.toLocaleString('zh-CN')} / 已发现 ${progress.discovered.toLocaleString('zh-CN')} 个目录`;
    const active = ['listing', 'saving', 'publishing'].includes(progress.phase);
    return { text: `${step} · ${counts}${failed ? ` · ${failed} 个失败` : ''}`, tone: progress.phase === 'queued' ? 'pending' : 'running',
      detail: active ? `${progress.path || '根目录'} · 已读取 ${progress.listedFiles.toLocaleString('zh-CN')} 个直属文件` : undefined, waiting: true };
  }
  if (ownError || (error && !failed)) return failedRefresh('目录清单读取失败', ownError || error!);
  if (error || failed) return { text: failed ? `${failed} 个目录读取失败` : '目录清单读取失败', error, tone: 'failed' };
  if (progress && tree.state === 'ready') return { text: `目录清单已完成 · ${progress.completed.toLocaleString('zh-CN')} 个目录` };
  return {};
}
const canvasCardBounds = (node: CanvasNode) => ({
  ...node.position,
  width: node.width ?? NODE_CARD_WIDTH,
  height: node.data.directory ? DIRECTORY_CARD_HEIGHT : NODE_CARD_HEIGHT,
});

type DirectoryBranch = {
  entry: DirectoryEntry;
  depth: number;
  children: DirectoryBranch[];
  height: number;
  top: number;
};

function layoutDirectoryBranches(nodeId: string, childrenByPath: Map<string, DirectoryEntry[]>, expanded: Set<string>) {
  const makeBranches = (path: string, depth: number): DirectoryBranch[] => (childrenByPath.get(path) ?? [])
    .map((entry) => ({ entry, depth, children: [], height: DIRECTORY_CARD_HEIGHT, top: 0 }));
  const firstLevel = expanded.has(nodeId) ? makeBranches('', 1) : [];
  const rows = [...firstLevel];
  let maxDepth = 0;
  for (const branch of rows) {
    maxDepth = Math.max(maxDepth, branch.depth);
    if (!expanded.has(directoryId(nodeId, branch.entry.path))) continue;
    branch.children = makeBranches(branch.entry.path, branch.depth + 1);
    for (const child of branch.children) rows.push(child);
  }
  const gapFor = (branches: DirectoryBranch[]) => branches.length >= DENSE_DIRECTORY_THRESHOLD
    ? DENSE_DIRECTORY_GAP : DIRECTORY_BRANCH_GAP;
  const span = (branches: DirectoryBranch[]) => branches.reduce((height, branch) => height + branch.height, 0)
    + Math.max(0, branches.length - 1) * gapFor(branches);
  for (let index = rows.length - 1; index >= 0; index--) {
    const branch = rows[index];
    branch.height = Math.max(DIRECTORY_CARD_HEIGHT, span(branch.children));
  }
  const place = (branches: DirectoryBranch[], center: number) => {
    let top = center - span(branches) / 2;
    const gap = gapFor(branches);
    for (const branch of branches) {
      branch.top = top;
      top += branch.height + gap;
    }
  };
  place(firstLevel, NODE_CARD_HEIGHT / 2);
  for (const branch of rows) place(branch.children, branch.top + branch.height / 2);
  return {
    rows,
    height: Math.max(NODE_CARD_HEIGHT, span(firstLevel)),
    width: NODE_CARD_WIDTH + maxDepth * (DIRECTORY_CARD_WIDTH + DIRECTORY_COLUMN_GAP),
  };
}

function StorageNode({ data, selected }: NodeProps<CanvasNode>) {
  const appLabel = data.baiduAppName === undefined ? null : (
    <small className="flow-node-app" title={data.baiduAppName ? `开放平台应用：${data.baiduAppName}` : '未填写应用名称'}>
      {data.baiduAppName ? `应用：${data.baiduAppName}` : '未填写应用名称'}
    </small>
  );
  const { node, status, connections, directory, inventory, inventoryDetail, inventoryError, inventoryWaiting, taskStatus, listingStats, indexStats: stats } = data;
  const state = node.enabled ? status?.state || 'unknown' : 'disabled';
  const photos = node.type === 'photos';
  const path = status?.root;
  const fileStats = stats?.imageFiles != null && stats.videoFiles != null ? stats : listingStats ?? stats;
  const media = nodeMediaState(stats, listingStats);
  const number = (value: number) => value.toLocaleString('zh-CN');
  const analysisProgress = media.kind === 'saved' ? `${number(media.analyzed)} / ${number(media.mediaCount)}`
    : media.kind === 'listed' ? (media.mediaCount === 0 ? '0 / 0' : `— / ${number(media.mediaCount)}`)
      : !node.enabled ? '节点已停用' : inventoryError ? '清单不可用' : inventoryWaiting ? '等待目录统计' : '未获取目录统计';
  const analysisHint = media.kind === 'saved' ? `已分析 ${number(media.analyzed)} 个，共 ${number(media.mediaCount)} 个可分析文件（超过 300 MB 的文件不计入）`
    : media.kind === 'listed' ? (media.mediaCount === 0 ? '当前目录没有可分析的图片或视频。' : '目录已读取，保存清单后可确认已分析数量。')
      : undefined;
  const role = { source: '仅发出', sink: '仅接收', both: '可收发' }[node.role];
  const TaskIcon = { completed: Check, running: LoaderCircle, pending: Clock3, failed: AlertCircle, partial: AlertCircle, idle: Minus }[taskStatus.tone];
  const taskBadge = <span className="flow-node-task" data-tone={taskStatus.tone} title={taskStatus.detail || taskStatus.text}>
    <TaskIcon size={15} aria-hidden="true" />
    <span>{taskStatus.text}</span>
    {!!taskStatus.more && <b aria-label={`另有 ${taskStatus.more} 项任务`}>+{taskStatus.more}</b>}
  </span>;
  const taskControl = <span className="flow-node-task-control">
    {taskBadge}
    {data.analysisAction && (
      <button type="button" className="flow-node-task-start nodrag nopan"
        aria-label={`开始分析 CLIP 与标签：${node.name}`}
        disabled={data.analysisAction.starting}
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
        onClick={(event) => { event.stopPropagation(); data.analysisAction?.start(); }}>
        {data.analysisAction.starting ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
        {data.analysisAction.starting ? '正在启动' : '开始分析'}
      </button>
    )}
  </span>;
  return (
    <div className={`flow-node ${directory ? 'is-directory' : ''} ${selected ? 'is-selected' : ''} ${!node.enabled ? 'is-disabled' : ''}`}
      style={{ width: NODE_CARD_WIDTH, height: directory ? DIRECTORY_CARD_HEIGHT : undefined }}>
      {directory && <Handle id="parent" type="target" position={Position.Left} className="directory-handle" isConnectable={false} />}
      {!directory && node.role !== 'source' && <Handle type="target" position={Position.Left} title="接收同步" />}
      <div className="flow-node-header">
        <div className="flow-node-icon" data-provider={node.type}><ProviderIcon type={node.type} size={node.type === 'baidu' ? 54 : 32} /></div>
        <div className="flow-node-copy">
          <strong title={node.name}>{node.name}</strong>
          {!directory && <span>{node.type === 'folder' ? '本地文件夹' : providerNames[node.type]} · {photos ? '只读' : role} · 连线 {connections?.incoming ?? 0} 入 / {connections?.outgoing ?? 0} 出</span>}
          {directory ? taskControl : appLabel}
        </div>
        <span className="flow-node-status" data-state={state} title={status?.error || undefined}>
          <i className={`state-dot state-${state}`} aria-hidden="true" />{stateLabel(state)}
        </span>
      </div>
      {!directory && (
        <dl className="flow-node-location">
          <div><dt>{photos ? '来源' : '目录'}</dt><dd><code title={path || undefined}>{photos ? 'macOS 照片' : path || '未读取'}</code></dd></div>
          <div><dt>ID</dt><dd><code title={node.id}>{node.id}</code></dd></div>
          {inventory && <div className="flow-node-inventory">
            <dt>清单</dt><dd><strong title={inventoryError || undefined}>{inventory}</strong>
              {inventoryDetail && <small title={inventoryDetail}>{inventoryDetail}</small>}</dd>
          </div>}
          <div><dt>任务</dt><dd>{taskControl}</dd></div>
        </dl>
      )}
      <dl className="flow-node-metrics">
        <div><dt>图片数</dt><dd>{fileStats?.imageFiles?.toLocaleString('zh-CN') ?? '—'}</dd></div>
        <div><dt>视频数</dt><dd>{fileStats?.videoFiles?.toLocaleString('zh-CN') ?? '—'}</dd></div>
        <div><dt>其他文件数</dt><dd>{fileStats?.imageFiles != null && fileStats.videoFiles != null
          ? (fileStats.files - fileStats.imageFiles - fileStats.videoFiles).toLocaleString('zh-CN') : '—'}</dd></div>
        <div><dt>图片与视频总大小</dt><dd>{photos ? '未统计' : fileStats?.mediaBytes != null ? formatBytes(fileStats.mediaBytes) : '—'}</dd></div>
        <div><dt>CLIP 与标签进度</dt><dd className="flow-node-analysis" title={analysisHint}
          data-unavailable={media.kind === 'unknown' || (media.kind === 'listed' && media.mediaCount > 0) || undefined}>{analysisProgress}</dd></div>
      </dl>
      {!directory && node.role !== 'sink' && <Handle type="source" position={Position.Right} title="发起同步" />}
      <Handle id="directories" type="source" position={Position.Right} className="directory-handle" style={DIRECTORY_HANDLE_STYLE} isConnectable={false} />
      <Handle id="directory-stub" type="target" position={Position.Right} className="directory-handle" style={DIRECTORY_HANDLE_STYLE} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { storage: StorageNode };

const asDirectoryNode = (root: GraphNode, entry: DirectoryEntry): GraphNode => ({
  ...root, id: entry.id, name: entry.label ?? entry.name, role: entry.role ?? root.role, enabled: entry.enabled ?? root.enabled, metadata: {},
});

function directoryStatus(root: GraphNode, entry: DirectoryEntry, tree: DirectoryTopology, statuses: Record<string, NodeStatus>) {
  const inherited = statuses[root.id];
  const own = statuses[entry.id];
  const error = tree.inventoryErrors?.[entry.path];
  const state = own?.state ?? (error && !entry.indexStats ? 'error' : root.enabled ? inherited?.state : undefined);
  if (!state) return undefined;
  return { ...(own ?? inherited), id: entry.id, type: root.type, role: entry.role ?? root.role,
    name: entry.label ?? entry.name, root: entry.location, state, indexStats: entry.indexStats ?? own?.indexStats,
    error: own?.error ?? (!entry.indexStats ? error : undefined) ?? inherited?.error };
}

const NODE_LIST_PAGE_SIZE = 50;
type NodeTaskStatus = (root: GraphNode, entry?: DirectoryEntry) => CardTaskStatus;
type GraphListRow = {
  root: GraphNode;
  node: GraphNode;
  entry?: DirectoryEntry;
  parent?: GraphListRow;
  depth: number;
  children: GraphListRow[];
  task: CardTaskStatus;
};
const taskFilterLabel = (task: CardTaskStatus) => task.filterLabel ?? task.text;

function GraphNodeList({ graph, directories, statuses, getTaskStatus, selectedId, onSelect, onAdd }: {
  graph: GraphSnapshot;
  directories: Record<string, DirectoryTopology>;
  statuses: Record<string, NodeStatus>;
  getTaskStatus: NodeTaskStatus;
  selectedId?: string;
  onSelect: (node: GraphNode, entry?: DirectoryEntry) => void;
  onAdd: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [requestedPage, setPage] = useState(0);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const { rows, counts } = useMemo(() => {
    const rows: GraphListRow[] = [];
    const counts = new Map<string, number>();
    const seen = new Set(graph.nodes.map(({ id }) => id));
    for (const root of graph.nodes) {
      const create = (node: GraphNode, entry?: DirectoryEntry): GraphListRow => {
        const task = getTaskStatus(root, entry);
        const label = taskFilterLabel(task);
        counts.set(label, (counts.get(label) ?? 0) + 1);
        return { root, node, entry, task, depth: 0, children: [] };
      };
      const rootRow = create(root);
      const byPath = new Map([['', rootRow]]);
      for (const entry of directories[root.id]?.entries ?? []) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        byPath.set(entry.path, create(asDirectoryNode(root, entry), entry));
      }
      for (const row of byPath.values()) {
        if (!row.entry) continue;
        let path = row.entry.parentPath;
        while (!byPath.has(path)) path = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        row.parent = byPath.get(path)!;
        row.parent.children.push(row);
      }
      const stack = [rootRow];
      while (stack.length) {
        const row = stack.pop()!;
        rows.push(row);
        for (let i = row.children.length - 1; i >= 0; i--) {
          const child = row.children[i];
          child.depth = row.depth + 1;
          stack.push(child);
        }
      }
    }
    return { rows, counts };
  }, [graph.nodes, directories, getTaskStatus]);
  const filtered = useMemo(() => {
    if (filter) return rows.filter(({ task }) => taskFilterLabel(task) === filter);
    if (!collapsed.size) return rows;
    let hiddenBelow = Infinity;
    return rows.filter(({ depth, node }) => {
      if (depth > hiddenBelow) return false;
      hiddenBelow = collapsed.has(node.id) ? depth : Infinity;
      return true;
    });
  }, [filter, rows, collapsed]);
  const count = Math.ceil(filtered.length / NODE_LIST_PAGE_SIZE);
  const page = Math.min(requestedPage, Math.max(0, count - 1));
  const pageRows = new Set(filtered.slice(page * NODE_LIST_PAGE_SIZE, (page + 1) * NODE_LIST_PAGE_SIZE));
  const visible = new Set<GraphListRow>();
  for (const row of pageRows) {
    let ancestor: GraphListRow | undefined = row;
    while (ancestor && !visible.has(ancestor)) {
      visible.add(ancestor);
      ancestor = ancestor.parent;
    }
  }
  const rowOrder = useMemo(() => new Map(rows.map((row, index) => [row, index])), [rows]);
  const visibleRows = [...visible].sort((a, b) => rowOrder.get(a)! - rowOrder.get(b)!);
  const options = [...new Set([...counts.keys(), ...(filter ? [filter] : [])])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const changePage = (next: number) => {
    setPage(next);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  return <section className="graph-node-list" aria-label="节点列表">
    <div className="graph-list-toolbar">
      <label htmlFor="graph-list-status">任务状态</label>
      <select id="graph-list-status" value={filter} onChange={(event) => { setFilter(event.target.value); changePage(0); }}>
        <option value="">全部状态</option>
        {options.map((state) => <option key={state} value={state}>{state}（{counts.get(state) ?? 0}）</option>)}
      </select>
      <span className="graph-list-count" role="status">{filtered.length.toLocaleString('zh-CN')} 个节点</span>
    </div>
    <div className="graph-list-scroll" ref={scrollRef}>
      {filtered.length ? <table className="graph-list-table">
        <thead><tr><th scope="col">节点</th><th scope="col">任务状态</th></tr></thead>
        <tbody>{visibleRows.map((row) => {
          const { root, node, entry, task, depth, children } = row;
          const path = entry ? `${root.name} / ${entry.path}` : statuses[root.id]?.root;
          const expanded = !collapsed.has(node.id);
          return <tr key={node.id} data-selected={selectedId === node.id || undefined}
            data-context={Boolean(filter) && !pageRows.has(row) || undefined}
            onClick={() => onSelect(root, entry)}>
            <td>
              <div className="graph-list-identity" style={{ paddingInlineStart: `min(${depth * 16}px, 12cqw)` }}>
                {!filter && children.length > 0 ? <button type="button" className="graph-list-toggle"
                  aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'}${node.name}的子目录`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setCollapsed((current) => {
                      const next = new Set(current);
                      if (!next.delete(node.id)) next.add(node.id);
                      return next;
                    });
                  }}>
                  {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                </button> : <span className="graph-list-toggle-spacer" aria-hidden="true" />}
                <span className="graph-list-icon"><ProviderIcon type={node.type} size={17} /></span>
                <div>
                  <button type="button" aria-current={selectedId === node.id || undefined} title={node.name}
                    onClick={(event) => { event.stopPropagation(); onSelect(root, entry); }}>{node.name}</button>
                  <small title={path}>{path || providerNames[node.type]}</small>
                </div>
              </div>
            </td>
            <td><span className="graph-list-state" data-tone={task.tone} title={task.detail || task.text}>
              <i className="state-dot" aria-hidden="true" />{task.text}
            </span></td>
          </tr>;
        })}</tbody>
      </table> : <WorkspaceState variant="fill" icon={List}
        title={rows.length ? '没有符合条件的节点' : '还没有存储节点'}
        action={rows.length
          ? <button className="secondary-button" onClick={() => { setFilter(''); changePage(0); }}>清除筛选</button>
          : <button className="primary-button" onClick={onAdd}><CirclePlus size={16} />新建节点</button>} />}
    </div>
    {count > 1 && <footer className="graph-list-footer">
      <WorkspacePagination label="节点列表分页" page={page} count={count} onChange={changePage} />
    </footer>}
  </section>;
}

type SyncEdge = Edge<{ openTask: (id: string) => void; direction: string }, 'syncTask'>;

function SyncTaskEdge({ id, data, markerEnd, style, interactionWidth, ...points }: EdgeProps<SyncEdge>) {
  const [path, x, y] = getBezierPath(points);
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} interactionWidth={interactionWidth} />
      <EdgeLabelRenderer>
        <button
          type="button"
          className="edge-task-button nodrag nopan"
          style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
          aria-label={`查看传输任务：${data?.direction ?? `${points.source} → ${points.target}`}`}
          title={data?.direction}
          onClick={(event) => { event.stopPropagation(); data?.openTask(id); }}
        >
          <GitBranch size={17} aria-hidden="true" />
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

type DirectoryEdge = Edge<{ stub?: boolean; toggle?: DirectoryToggle }, 'directory'>;

function DirectoryBranchEdge({ id, data, ...points }: EdgeProps<DirectoryEdge>) {
  const { sourceX, sourceY } = points;
  const stemX = sourceX + DIRECTORY_STEM;
  const [curve] = getBezierPath({ ...points, sourceX: stemX });
  const stem = `M ${sourceX},${sourceY} H ${stemX}`;
  const toggle = data?.toggle;
  const busy = toggle?.discovering && toggle.count == null && toggle.expanded;
  const Icon = busy ? LoaderCircle : toggle?.retry ? RefreshCw : toggle?.expanded ? Minus : Plus;
  const countLabel = toggle?.count === undefined ? undefined : `${toggle.count} 个直接子节点`;
  return (
    <>
      {(!toggle || data?.stub) && <BaseEdge id={id} path={data?.stub ? stem : `${stem} ${curve}`} interactionWidth={0} />}
      {toggle && <EdgeLabelRenderer>
        <button
          type="button"
          className="directory-edge-toggle nodrag nopan"
          style={{ transform: `translate(-50%, -50%) translate(${sourceX + DIRECTORY_TOGGLE_OFFSET}px, ${sourceY}px)` }}
          aria-label={toggle.label}
          aria-description={countLabel}
          aria-expanded={toggle.expanded}
          aria-busy={busy || undefined}
          title={[toggle.error || toggle.label, countLabel].filter(Boolean).join(' · ')}
          onClick={(event) => { event.stopPropagation(); toggle.activate(); }}
        >
          <Icon size={countLabel ? 18 : 20} className={busy ? 'spin' : undefined} aria-hidden="true" />
          {toggle.count !== undefined && <span aria-hidden="true">{toggle.count}</span>}
        </button>
      </EdgeLabelRenderer>}
    </>
  );
}

const edgeTypes = { syncTask: SyncTaskEdge, directory: DirectoryBranchEdge };

const SYNC_EDGE_MARKERS = {
  enabled: { type: MarkerType.ArrowClosed, color: '#4c691f', width: 40, height: 40, markerUnits: 'userSpaceOnUse' },
  disabled: { type: MarkerType.ArrowClosed, color: '#70776d', width: 40, height: 40, markerUnits: 'userSpaceOnUse' },
};

function storedNodePosition(node: GraphNode): XYPosition | null {
  const layout = node.metadata.layout;
  if (!layout || typeof layout !== 'object') return null;
  const position = (layout as Record<string, unknown>).position;
  if (!position || typeof position !== 'object') return null;
  const { x, y } = position as Record<string, unknown>;
  return typeof x === 'number' && Number.isFinite(x)
    && typeof y === 'number' && Number.isFinite(y)
    ? { x, y }
    : null;
}

function writeNodePosition(node: GraphNode, position: XYPosition) {
  const layout = node.metadata.layout;
  return api.updateNode(node.id, {
    metadata: {
      ...node.metadata,
      layout: { ...(layout && typeof layout === 'object' ? layout : {}), position },
    },
  });
}

function Dialog({
  open,
  title,
  eyebrow,
  headerAction,
  children,
  onClose,
}: {
  open: boolean;
  title: string;
  eyebrow: string;
  headerAction?: React.ReactNode;
  children: React.ReactNode;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="dialog" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-head">
          <div><span>{eyebrow}</span><h2>{title}</h2></div>
          <div className="dialog-head-actions">
            {headerAction}
            <button className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
          </div>
        </header>
        {children}
      </section>
    </div>
  );
}

function App() {
  const [view, setView] = useState<ViewId>(viewFromLocation);
  const [graphView, setGraphView] = useState<'topology' | 'list'>('topology');
  const [graph, setGraph] = useState<GraphSnapshot>(EMPTY_GRAPH);
  const [statuses, setStatuses] = useState<Record<string, NodeStatus>>({});
  const [listingStats, setListingStats] = useState<Record<string, ListingStats | undefined>>({});
  const [tasks, setTasks] = useState<SyncTask[]>([]);
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[] | null>(null);
  const [backgroundTaskFilter, setBackgroundTaskFilter] = useState<TaskFilter>('active');
  const visibleBackgroundTasks = useMemo(() => {
    const visible = backgroundTasks?.filter((task) => matchesTaskFilter(task, backgroundTaskFilter));
    if (backgroundTaskFilter === 'active') {
      visible?.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    }
    return visible ?? null;
  }, [backgroundTasks, backgroundTaskFilter]);
  const [backgroundTaskError, setBackgroundTaskError] = useState(false);
  const [backgroundTaskRefresh, setBackgroundTaskRefresh] = useState(0);
  const [duplicateResult, setDuplicateResult] = useState<DuplicateCheckResult | null>(null);
  const [duplicateMediaType, setDuplicateMediaType] = useState<CatalogMediaType | null>(null);
  const [duplicateNodeId, setDuplicateNodeId] = useState(() => {
    try { return localStorage.getItem('cubby.duplicateNodeId') || ''; } catch { return ''; }
  });
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [cleanupTab, setCleanupTab] = useState<CleanupTab>('duplicates');
  const [cleanupRevision, setCleanupRevision] = useState(0);
  useEffect(() => {
    if (view !== 'cleanup') setCleanupTab('duplicates');
  }, [view]);
  const [tagsRefresh, setTagsRefresh] = useState(0);
  const [authorizationRefresh, setAuthorizationRefresh] = useState(0);
  const [baiduAppNames, setBaiduAppNames] = useState(new Map<string, string | null>());
  useEffect(() => {
    if (view !== 'graph' || !graph.nodes.some(({ type }) => type === 'baidu')) return;
    let current = true;
    void api.baiduConnections().then(({ connections }) => {
      if (current) setBaiduAppNames(new Map(connections.flatMap(({ appName, nodes }) => (
        nodes.map(({ id }) => [id, appName] as const)
      ))));
    }).catch(() => {});
    return () => { current = false; };
  }, [view, graph.nodes]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedDirectory, setSelectedDirectory] = useState<{ node: GraphNode; entry: DirectoryEntry } | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [directoryTopologies, setDirectoryTopologies] = useState<Record<string, DirectoryTopology>>({});
  const [directoryRefresh, setDirectoryRefresh] = useState(0);
  const [expandedDirectories, setExpandedDirectories] = useState<Set<string>>(() => new Set());
  const [focusBranchId, setFocusBranchId] = useState<string | null>(null);
  const [locateTarget, setLocateTarget] = useState<string | null>(null);
  const onLocated = useCallback((id: string) => {
    setLocateTarget((current) => current === id ? null : current);
  }, []);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [online, setOnline] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [nodeDialog, setNodeDialog] = useState(false);
  const [volumeForNode, setVolumeForNode] = useState<MountedVolume | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [nodeMotion, setNodeMotion] = useState<Record<string, NodeMotion>>({});
  const [nodeMeasurements, setNodeMeasurements] = useState<Record<string, NonNullable<CanvasNode['measured']>>>({});

  const notify = useCallback((kind: 'success' | 'error', message: string) => {
    setNotice({ kind, message });
    window.setTimeout(() => setNotice(null), 3200);
  }, []);

  const loadGraph = useCallback(async (renamed?: { from: string; to: string }) => {
    const next = await api.graph();
    setGraph(next);
    setDirectoryRefresh((value) => value + 1);
    setSelectedDirectory((current) => current && next.nodes.some((node) => node.id === current.node.id) ? current : null);
    setSelectedNodeId((current) => {
      const id = renamed && current === renamed.from ? renamed.to : current;
      return id && next.nodes.some((node) => node.id === id) ? id : null;
    });
    const settled = await Promise.allSettled(
      next.nodes.map(async (node) => [node.id, await api.nodeStatus(node.id)] as const),
    );
    setStatuses((current) => ({ ...current, ...Object.fromEntries(settled.map((result, index) => {
      const node = next.nodes[index];
      return result.status === 'fulfilled' ? result.value : [node.id, {
        id: node.id, type: node.type, name: node.name, role: node.role,
        root: current[node.id]?.root, indexStats: current[node.id]?.indexStats,
        state: 'error', error: '无法读取节点连接状态，请刷新重试',
      }];
    })) }));
    return next;
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([
        loadGraph(),
        api.syncTasks().then(({ tasks: rows }) => setTasks(rows)),
        api.health().then(() => setOnline(true)),
      ]);
    } catch (error) {
      setOnline(false);
      notify('error', error instanceof Error ? error.message : '无法连接 Calculate');
    } finally {
      setLoading(false);
    }
  }, [loadGraph, notify]);

  useEffect(() => { void refreshAll(); }, [refreshAll]);

  const viewingTasks = view === 'tasks';
  useEffect(() => { if (!viewingTasks) setBackgroundTaskFilter('active'); }, [viewingTasks]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const { tasks: rows } = await api.backgroundTasks(controller.signal);
        if (!controller.signal.aborted) {
          setBackgroundTasks(rows);
          setBackgroundTaskError(false);
        }
      } catch {
        if (!controller.signal.aborted) setBackgroundTaskError(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(read, viewingTasks ? 1200 : 3500);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [viewingTasks, backgroundTaskRefresh]);

  useEffect(() => {
    if (view !== 'graph' && view !== 'tasks') return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const { directories, analysisRunning } = await api.directoryTopologies(controller.signal);
        if (controller.signal.aborted) return;
        setDirectoryTopologies(directories);
        setSelectedDirectory((current) => {
          if (!current) return null;
          const tree = directories[current.node.id];
          const entry = tree?.entries.find((item) => item.path === current.entry.path);
          return entry ? { ...current, entry } : tree?.state === 'ready' ? null : current;
        });
        if ((view === 'graph' && analysisRunning) || Object.values(directories).some(({ state }) => state === 'running')) {
          timer = setTimeout(read, view === 'graph' ? 900 : 2500);
        }
      } catch {
        // A failed read must not clear the directory tree already shown on the canvas.
        if (!controller.signal.aborted) timer = setTimeout(read, 2500);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [view, directoryRefresh]);

  const discoverDirectories = useCallback((id: string) => {
    void api.discoverDirectories(id).then(({ directories }) => {
      setDirectoryTopologies(directories);
      setDirectoryRefresh((value) => value + 1);
    }).catch((error) => notify('error', error instanceof Error ? error.message : '无法读取子目录'));
  }, [notify]);

  const toggleDirectory = useCallback((id: string) => {
    setExpandedDirectories((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const toggleBranch = useCallback((id: string, expanded: boolean) => {
    toggleDirectory(id);
    setFocusBranchId((current) => expanded ? (current === id ? null : current) : id);
  }, [toggleDirectory]);
  const onFocusedBranch = useCallback(() => setFocusBranchId(null), []);

  useEffect(() => {
    const onHashChange = () => setView(viewFromLocation());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    const nodeIds = new Set(graph.nodes.map((node) => node.id));
    const prune = <T,>(current: Record<string, T>, keep: (id: string) => boolean) => {
      const staleIds = Object.keys(current).filter((nodeId) => !keep(nodeId));
      if (!staleIds.length) return current;
      const next = { ...current };
      for (const nodeId of staleIds) delete next[nodeId];
      return next;
    };
    setNodeMotion((current) => prune(current, (id) => nodeIds.has(id)));
    setNodeMeasurements((current) => prune(current, (id) => (
      nodeIds.has(id) || (id.startsWith('dir/') && nodeIds.has(id.split('/', 2)[1]))
    )));
  }, [graph.nodes]);

  const selectedNode = graph.nodes.find((node) => node.id === selectedNodeId) || null;
  const selectedDirectoryId = selectedDirectory?.entry.id;
  const selectedTree = directoryTopologies[selectedNode?.id ?? selectedDirectory?.node.id ?? ''];
  const selectedStatusId = selectedNode?.id ?? selectedDirectoryId ?? '';
  const selectedIndexStats = (selectedNode ? selectedTree?.rootIndexStats : selectedDirectory?.entry.indexStats)
    ?? statuses[selectedStatusId]?.indexStats;
  const selectedInventory = inventoryActivity(selectedTree, selectedDirectory?.entry.path, Boolean(selectedIndexStats),
    Boolean(listingStats[selectedStatusId]), selectedNode?.type === 'photos');
  const selectedPublish = backgroundTasks?.find((task) => task.type === 'publish'
    && task.nodeId === (selectedNode?.id ?? selectedDirectoryId));
  const inventoryTaskVersion = backgroundTasks?.filter((task) => isInventoryTask(task) && task.state === 'completed')
    .slice(0, 1).map((task) => task.id).join('') ?? '';
  useEffect(() => {
    if (inventoryTaskVersion) setDirectoryRefresh((value) => value + 1);
  }, [inventoryTaskVersion]);
  const selectedInventoryVersion = selectedTree
    ? [selectedTree.state, selectedIndexStats?.files, selectedIndexStats?.bytes,
      selectedIndexStats?.fingerprintedFiles, selectedIndexStats?.analyzedFiles, selectedIndexStats?.analysisEligibleFiles,
      selectedPublish?.id, selectedPublish?.state, inventoryTaskVersion].join(':')
    : [selectedPublish?.id, selectedPublish?.state, inventoryTaskVersion].join(':');
  useEffect(() => {
    if (!selectedDirectoryId) return;
    let current = true;
    void api.nodeStatus(selectedDirectoryId).then((status) => {
      if (current) setStatuses((previous) => ({ ...previous, [selectedDirectoryId]: status }));
    }).catch(() => {});
    return () => { current = false; };
  }, [selectedDirectoryId, directoryRefresh]);
  const selectedEdge = graph.edges.find((edge) => edge.id === selectedEdgeId) || null;
  const selectedTask = selectedEdge ? tasks.find((task) => task.edgeId === selectedEdge.id) : undefined;

  const selectGraphNode = (node: GraphNode, entry?: DirectoryEntry) => {
    setSelectedNodeId(entry ? null : node.id);
    setSelectedDirectory(entry ? { node, entry } : null);
    setSelectedEdgeId(null);
  };

  const locateGraphNode = (node: GraphNode, entry?: DirectoryEntry) => {
    setGraphView('topology');
    setFocusBranchId(null);
    setLocateTarget(entry ? directoryId(node.id, entry.path) : node.id);
    if (entry) {
      setExpandedDirectories((current) => {
        const next = new Set(current).add(node.id);
        let ancestor = '';
        for (const part of entry.parentPath ? entry.parentPath.split('/') : []) {
          ancestor = ancestor ? `${ancestor}/${part}` : part;
          next.add(directoryId(node.id, ancestor));
        }
        return next.size === current.size ? current : next;
      });
    }
    selectGraphNode(node, entry);
  };

  const selectEdge = useCallback((id: string) => {
    setSelectedEdgeId(id);
    setSelectedNodeId(null);
    setSelectedDirectory(null);
    if (window.matchMedia('(max-width: 760px)').matches) {
      requestAnimationFrame(() => document.getElementById('graph-inspector')?.scrollIntoView({ block: 'nearest' }));
    }
  }, []);

  const refreshDirectoryStats = useCallback(() => setDirectoryRefresh((value) => value + 1), []);
  const updateNodeIndexStats = useCallback((database: NodeDatabase) => {
    setStatuses((current) => {
      const status = current[database.nodeId];
      if (!status) return current;
      return { ...current, [database.nodeId]: { ...status, indexStats: database.indexStats } };
    });
    setDirectoryTopologies((current) => {
      let updated = false;
      const next = Object.fromEntries(Object.entries(current).map(([id, tree]) => {
        if (id === database.nodeId) {
          updated = true;
          return [id, { ...tree, rootIndexStats: database.indexStats }];
        }
        if (!tree.entries.some((entry) => entry.id === database.nodeId)) return [id, tree];
        updated = true;
        return [id, { ...tree, entries: tree.entries.map((entry) => (
          entry.id === database.nodeId ? { ...entry, indexStats: database.indexStats } : entry
        )) }];
      }));
      return updated ? next : current;
    });
    refreshDirectoryStats();
  }, [refreshDirectoryStats]);
  const updateNodeListingStats = useCallback((content: NodeContent) => {
    if (content.path !== content.root || content.start !== 0 || content.cached) return;
    let stats: ListingStats | undefined;
    if (content.nextStart === null) {
      stats = { files: 0, imageFiles: 0, videoFiles: 0, mediaBytes: 0, analysisEligibleFiles: 0 };
      for (const entry of content.entries) {
        if (entry.kind !== 'file') continue;
        stats.files++;
        if (entry.mediaType === 'image') stats.imageFiles++;
        else if (entry.mediaType === 'video') stats.videoFiles++;
        else continue;
        stats.mediaBytes += entry.size;
        if (entry.analysisEligible !== false) stats.analysisEligibleFiles++;
      }
    }
    setListingStats((current) => ({ ...current, [content.nodeId]: stats }));
  }, []);

  const connectionsByNode = useMemo(() => {
    const counts = new Map<string, { incoming: number; outgoing: number }>();
    const count = (id: string, direction: 'incoming' | 'outgoing') => {
      const node = counts.get(id) ?? { incoming: 0, outgoing: 0 };
      node[direction]++;
      counts.set(id, node);
    };
    for (const edge of graph.edges) {
      count(edge.sourceId, 'outgoing');
      count(edge.targetId, 'incoming');
    }
    return counts;
  }, [graph.edges]);

  const tasksByNode = useMemo(() => {
    const result = new Map<string, BackgroundTask[]>();
    const categories = new Map<string, Set<string>>();
    for (const task of backgroundTasks ?? []) {
      if (task.state === 'draft' || task.state === 'cancelled') continue;
      for (const id of new Set([task.nodeId, task.targetNodeId])) {
        if (!id) continue;
        // Automatic cloud inventory and saving a browsed listing both update the same directory inventory.
        const key = task.type === 'transfer' ? task.id : isInventoryTask(task) ? 'inventory' : `${task.type}:${task.mediaType ?? ''}`;
        const seen = categories.get(id) ?? new Set<string>();
        const rows = result.get(id) ?? [];
        if (!seen.has(key) || task.state === 'running' || task.state === 'pending') rows.push(task);
        seen.add(key);
        categories.set(id, seen);
        result.set(id, rows);
      }
    }
    return result;
  }, [backgroundTasks]);
  const taskStatusKnown = backgroundTasks !== null && !backgroundTaskError;
  const getNodeTaskStatus = useCallback<NodeTaskStatus>((root, entry) => {
    const id = entry?.id ?? root.id;
    const tree = directoryTopologies[root.id];
    const stats = (entry ? entry.indexStats : tree?.rootIndexStats) ?? statuses[id]?.indexStats;
    const listing = listingStats[id];
    const inventory = inventoryActivity(tree, entry?.path, Boolean(stats), Boolean(listing), root.type === 'photos');
    return cardTaskStatus(tasksByNode.get(id) ?? [], inventory, {
      enabled: root.enabled && entry?.enabled !== false,
      known: taskStatusKnown,
      media: nodeMediaState(stats, listing),
      inventoryName: taskTitles[root.type === 'baidu' ? 'cloud_inventory' : 'inventory'],
    });
  }, [directoryTopologies, statuses, listingStats, tasksByNode, taskStatusKnown]);
  const startingCardAnalyses = useRef(new Set<string>());
  const [cardAnalysisRequests, setCardAnalysisRequests] = useState<string[]>([]);
  const startCardAnalysis = useCallback(async (id: string) => {
    if (startingCardAnalyses.current.has(id)) return;
    startingCardAnalyses.current.add(id);
    setCardAnalysisRequests([...startingCardAnalyses.current]);
    try {
      const { started } = await api.startPendingMediaAnalysis(id);
      notify('success', started.length ? '已启动待分析任务' : '暂无待分析文件');
      try {
        setBackgroundTasks((await api.backgroundTasks()).tasks);
      } catch { /* The regular refresh will pick up the task. */ }
    } catch (error) {
      notify('error', error instanceof Error ? error.message : '无法启动媒体分析');
    } finally {
      setBackgroundTaskRefresh((value) => value + 1);
      refreshDirectoryStats();
      startingCardAnalyses.current.delete(id);
      setCardAnalysisRequests([...startingCardAnalyses.current]);
    }
  }, [notify, refreshDirectoryStats]);

  const { layoutNodes, directoryEdges, layoutGroups } = useMemo(() => {
    const roleCounts = new Map<number, number>();
    const placed: Array<XYPosition & { width: number; height: number }> = [];
    const nodes: CanvasNode[] = [];
    const directoryEdges: DirectoryEdge[] = [];
    const layoutGroups: { node: GraphNode; width: number; height: number }[] = [];
    const directoryEdgeDefaults = {
      type: 'directory',
      sourceHandle: 'directories',
      className: 'flow-directory-edge',
      selectable: false,
      focusable: false,
      deletable: false,
    } as const;
    const addDirectoryToggle = (id: string, name: string, stub: boolean, options: Omit<DirectoryToggle, 'label'>) => {
      const action = options.retry ? '重试读取' : options.expanded ? '收起' : '展开';
      directoryEdges.push({
        ...directoryEdgeDefaults, id: `branch/${id}`, source: id, target: id,
        targetHandle: 'directory-stub', data: { stub, toggle: { ...options, label: `${action}子目录：${name}` } },
      });
    };
    const cards = [...graph.nodes]
      .sort(compareGraphNodes)
      .map((node) => {
        const column = ROLE_ORDER[node.role];
        const row = roleCounts.get(column) || 0;
        roleCounts.set(column, row + 1);
        const stored = storedNodePosition(node);
        return { node, stored, target: stored || {
          x: 70 + column * (NODE_CARD_WIDTH + NODE_CARD_GAP * 2),
          y: 72 + row * (NODE_CARD_HEIGHT + NODE_CARD_GAP * 1.5),
        } };
      })
      .sort((a, b) => Number(Boolean(b.stored)) - Number(Boolean(a.stored)) || a.target.y - b.target.y);
    for (const { node, target } of cards) {
      const tree = Object.hasOwn(directoryTopologies, node.id) ? directoryTopologies[node.id] : undefined;
      const rootStats = tree?.rootIndexStats ?? statuses[node.id]?.indexStats;
      const inventory = inventoryActivity(tree, undefined, Boolean(rootStats), Boolean(listingStats[node.id]), node.type === 'photos');
      const branches = new Map<string, DirectoryEntry[]>();
      for (const entry of tree?.entries ?? []) {
        if (!branches.has(entry.parentPath)) branches.set(entry.parentPath, []);
        branches.get(entry.parentPath)!.push(entry);
      }
      const { rows, width, height } = layoutDirectoryBranches(node.id, branches, expandedDirectories);
      layoutGroups.push({ node, width, height });
      const position = { ...target };
      const topOffset = (NODE_CARD_HEIGHT - height) / 2;
      let top = position.y + topOffset;
      let overlap: (typeof placed)[number] | undefined;
      while ((overlap = placed.find((other) => (
        position.x < other.x + other.width + NODE_CARD_GAP
        && other.x < position.x + width + NODE_CARD_GAP
        && top < other.y + other.height + NODE_CARD_GAP
        && other.y < top + height + NODE_CARD_GAP
      )))) {
        top = overlap.y + overlap.height + NODE_CARD_GAP;
      }
      position.y = top - topOffset;
      placed.push({ x: position.x, y: top, width, height });
      const rootChildren = branches.get('')?.length ?? 0;
      const rootExpanded = expandedDirectories.has(node.id);
      if (node.type !== 'photos' && (rootChildren || (node.enabled && tree?.state !== 'ready'))) {
        const retry = !rootChildren && tree?.state === 'error';
        addDirectoryToggle(node.id, node.name, !rootChildren || !rootExpanded, {
          expanded: rootExpanded,
          count: rootChildren || undefined,
          discovering: (tree?.state === 'running' && (!tree.inventoryProgress ||
            (tree.inventoryProgress.activeDirectories
              ? ['checking', 'listing'].includes(tree.inventoryProgress.activeDirectories['']?.phase)
              : (tree.inventoryProgress.path === '' && ['queued', 'checking', 'listing'].includes(tree.inventoryProgress.phase)))))
            || (rootExpanded && !tree && focusBranchId === node.id),
          error: tree?.error,
          retry,
          activate: () => {
            if (!retry || !rootExpanded) toggleBranch(node.id, rootExpanded);
            if (retry || (!rootExpanded && (!tree || Boolean(tree.error)))) discoverDirectories(node.id);
          },
        });
      }
      nodes.push({
        id: node.id,
        type: 'storage',
        position,
        data: {
          node, baiduAppName: node.type === 'baidu' ? baiduAppNames.get(node.id) : undefined,
          status: statuses[node.id] && {
            ...statuses[node.id], indexStats: rootStats,
          }, connections: connectionsByNode.get(node.id),
          inventory: inventory.text, inventoryDetail: inventory.detail, inventoryError: inventory.error,
          inventoryWaiting: inventory.waiting,
          listingStats: listingStats[node.id],
          indexStats: rootStats,
          taskStatus: getNodeTaskStatus(node),
        },
        selected: selectedNodeId === node.id,
      });
      for (const { entry, depth, top, height: branchHeight } of rows) {
        const stats = entry.indexStats ?? statuses[entry.id]?.indexStats;
        const inventory = inventoryActivity(tree, entry.path, Boolean(stats), Boolean(listingStats[entry.id]));
        const id = directoryId(node.id, entry.path);
        const count = branches.get(entry.path)?.length ?? 0;
        const expanded = expandedDirectories.has(id);
        if (count) {
          addDirectoryToggle(id, entry.label ?? entry.name, !expanded, {
            expanded, count, activate: () => toggleBranch(id, expanded),
          });
        }
        nodes.push({
          id,
          type: 'storage',
          position: {
            x: position.x + NODE_CARD_WIDTH + DIRECTORY_COLUMN_GAP + (depth - 1) * (DIRECTORY_CARD_WIDTH + DIRECTORY_COLUMN_GAP),
            y: position.y + top + (branchHeight - DIRECTORY_CARD_HEIGHT) / 2,
          },
          width: DIRECTORY_CARD_WIDTH,
          draggable: false,
          connectable: false,
          data: {
            node: asDirectoryNode(node, entry), directory: entry, directoryRootId: node.id,
            inventory: inventory.text, inventoryDetail: inventory.detail, inventoryError: inventory.error,
            inventoryWaiting: tree?.state === 'running',
            listingStats: listingStats[entry.id],
            indexStats: stats,
            taskStatus: getNodeTaskStatus(node, entry),
            status: tree && directoryStatus(node, entry, tree, statuses),
          },
          selected: node.id === selectedDirectory?.node.id && entry.path === selectedDirectory.entry.path,
          ariaLabel: `子目录：${entry.path}`,
        });
        directoryEdges.push({
          ...directoryEdgeDefaults,
          id,
          source: entry.parentPath ? directoryId(node.id, entry.parentPath) : node.id,
          target: id,
          targetHandle: 'parent',
        });
      }
    }
    return { layoutNodes: nodes, directoryEdges, layoutGroups };
  }, [graph.nodes, selectedNodeId, selectedDirectory, statuses, connectionsByNode, baiduAppNames,
    directoryTopologies, expandedDirectories, toggleBranch, discoverDirectories, focusBranchId, getNodeTaskStatus, listingStats]);

  // Reuse measurements across renders so React Flow keeps handles mounted.
  const measuredNodes = useMemo(() => layoutNodes.map((original) => {
    const id = original.data.node.id;
    const starting = cardAnalysisRequests.includes(id);
    const node = starting || canStartCardAnalysis(original.data, tasksByNode.get(id) ?? [], taskStatusKnown)
      ? { ...original, data: { ...original.data, analysisAction: { starting, start: () => void startCardAnalysis(id) } } }
      : original;
    const measured = nodeMeasurements[node.id];
    if (node.data.directory && measured?.height !== DIRECTORY_CARD_HEIGHT) return node;
    return measured ? { ...node, measured } : node;
  }), [layoutNodes, nodeMeasurements, cardAnalysisRequests, startCardAnalysis, tasksByNode, taskStatusKnown]);

  const rootPositions = useMemo(() => new Map(layoutNodes
    .filter((node) => !node.data.directory).map((node) => [node.id, node.position])), [layoutNodes]);

  const flowNodes = useMemo(() => measuredNodes.map((node) => {
    if (node.data.directoryRootId) {
      const root = node.data.directoryRootId;
      const rootMotion = nodeMotion[root];
      const rootPosition = rootPositions.get(root);
      return rootMotion && rootPosition ? {
        ...node,
        position: {
          x: node.position.x + rootMotion.position.x - rootPosition.x,
          y: node.position.y + rootMotion.position.y - rootPosition.y,
        },
      } : node;
    }
    const motion = nodeMotion[node.id];
    return motion ? { ...node, ...motion } : node;
  }), [measuredNodes, nodeMotion, rootPositions]);

  const flowEdges = useMemo<Edge[]>(() => {
    const names = new Map(graph.nodes.map((node) => [node.id, node.name]));
    const running = new Set(tasks.filter((task) => task.state === 'running').map((task) => task.edgeId));
    const syncEdges: SyncEdge[] = graph.edges.map((edge) => {
      const direction = `${names.get(edge.sourceId) ?? edge.sourceId} → ${names.get(edge.targetId) ?? edge.targetId}`;
      return {
        id: edge.id,
        source: edge.sourceId,
        target: edge.targetId,
        type: 'syncTask',
        data: { openTask: selectEdge, direction },
        ariaLabel: `同步方向：${direction}`,
        markerEnd: edge.enabled ? SYNC_EDGE_MARKERS.enabled : SYNC_EDGE_MARKERS.disabled,
        animated: edge.enabled && running.has(edge.id),
        selected: selectedEdgeId === edge.id,
        className: edge.enabled ? 'flow-edge-active' : 'flow-edge-disabled',
      };
    });
    return [...directoryEdges, ...syncEdges];
  }, [graph.edges, graph.nodes, tasks, selectedEdgeId, selectEdge, directoryEdges]);

  const run = async (operation: () => Promise<void>, success?: string) => {
    setWorking(true);
    try {
      await operation();
      if (success) notify('success', success);
    } catch (error) {
      notify('error', error instanceof Error ? error.message : '操作失败');
    } finally {
      setWorking(false);
    }
  };

  const connectNodes = (connection: Connection) => {
    const { source, target } = connection;
    if (!source || !target || working || source.startsWith('dir/') || target.startsWith('dir/')) return;
    void run(async () => {
      const { edge, task, revision } = await api.createEdge({ sourceId: source, targetId: target });
      setGraph((current) => ({
        ...current,
        revision: Math.max(current.revision, revision),
        edges: [...current.edges.filter((item) => item.id !== edge.id), edge],
      }));
      if (task) setTasks((current) => [...current.filter((item) => item.id !== task.id), task]);
      selectEdge(edge.id);
    }, '节点连线已创建');
  };

  const changeCanvasNodes = useCallback((changes: CanvasNodeChange[]) => {
    if (changes.some((change) => change.type === 'position')) {
      setNodeMotion((current) => {
        let next = current;
        for (const change of changes) {
          if (change.type !== 'position') continue;
          const previous = next[change.id];
          const position = change.position ?? previous?.position;
          if (!position) continue;
          const dragging = change.dragging ?? previous?.dragging;
          if (previous?.position === position && previous.dragging === dragging) continue;
          if (next === current) next = { ...current };
          next[change.id] = { position, dragging };
        }
        return next;
      });
    }
    if (changes.some((change) => change.type === 'dimensions')) {
      setNodeMeasurements((current) => {
        let next = current;
        for (const change of changes) {
          if (change.type !== 'dimensions' || !change.dimensions) continue;
          const { width, height } = change.dimensions;
          const previous = next[change.id];
          if (previous?.width === width && previous?.height === height) continue;
          if (next === current) next = { ...current };
          next[change.id] = change.dimensions;
        }
        return next;
      });
    }
  }, []);

  const saveNodePosition = useCallback(async (nodeId: string, position: XYPosition) => {
    const node = graph.nodes.find((item) => item.id === nodeId);
    if (!node) return;
    try {
      const result = await writeNodePosition(node, position);
      setGraph((current) => ({
        ...current,
        revision: Math.max(current.revision, result.revision),
        nodes: current.nodes.map((item) => item.id === nodeId ? result.node : item),
      }));
    } catch (error) {
      notify('error', error instanceof Error ? error.message : '无法保存节点位置');
      await loadGraph().catch(() => undefined);
    } finally {
      setNodeMotion((current) => {
        const motion = current[nodeId];
        if (!motion || motion.dragging || motion.position.x !== position.x || motion.position.y !== position.y) return current;
        const next = { ...current };
        delete next[nodeId];
        return next;
      });
    }
  }, [graph.nodes, loadGraph, notify]);

  const organizeGraph = () => run(async () => {
    const gap = NODE_CARD_GAP + 32;
    const margin = 72;
    const targetWidth = Math.max(
      2 * NODE_CARD_WIDTH + gap,
      Math.sqrt(layoutGroups.reduce((area, { width, height }) => area + (width + gap) * (height + gap), 0) * 1.4),
    );
    let x = margin;
    let y = margin;
    let rowHeight = 0;
    const changes: { node: GraphNode; position: XYPosition }[] = [];
    for (const { node, width, height } of [...layoutGroups].sort((a, b) => compareGraphNodes(a.node, b.node))) {
      if (x > margin && x - margin + width > targetWidth) {
        x = margin;
        y += rowHeight + gap;
        rowHeight = 0;
      }
      const position = { x, y: y + (height - NODE_CARD_HEIGHT) / 2 };
      const stored = storedNodePosition(node);
      if (stored?.x !== position.x || stored.y !== position.y) changes.push({ node, position });
      x += width + gap;
      rowHeight = Math.max(rowHeight, height);
    }
    if (!changes.length) return;
    const results = await Promise.allSettled(changes.map(({ node, position }) => writeNodePosition(node, position)));
    const updated = new Map<string, GraphNode>();
    let revision = 0;
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      updated.set(result.value.node.id, result.value.node);
      revision = Math.max(revision, result.value.revision);
    }
    setGraph((current) => ({
      ...current,
      revision: Math.max(current.revision, revision),
      nodes: current.nodes.map((node) => updated.get(node.id) ?? node),
    }));
    const failed = results.length - updated.size;
    if (failed) throw new Error(`${failed} 个节点的位置未能保存，可重新整理`);
  });

  const deleteSelection = () => {
    if (selectedNode) {
      if (!window.confirm(`删除节点“${selectedNode.name}”及相关连线和任务记录？`)) return;
      void run(async () => {
        await api.deleteNode(selectedNode.id);
        setSelectedNodeId(null);
        await Promise.all([loadGraph(), api.syncTasks().then(({ tasks: rows }) => setTasks(rows))]);
      }, '节点已删除');
    } else if (selectedEdge) {
      void run(async () => {
        await api.deleteEdge(selectedEdge.id);
        setSelectedEdgeId(null);
        await Promise.all([loadGraph(), api.syncTasks().then(({ tasks: rows }) => setTasks(rows))]);
      }, '连线已删除');
    }
  };

  const changeView = (next: ViewId) => {
    setView(next);
    if (viewFromLocation() !== next) window.location.hash = next;
    setSidebarOpen(false);
  };

  const meta = VIEW_META[view];
  const PageIcon = meta.icon;
  const hasOwnRefresh = viewingTasks || view === 'files' || view === 'tags' || view === 'authorization';
  const refreshWorkspace = () => {
    if (view === 'files') setCatalogRefresh((value) => value + 1);
    else if (view === 'tags') setTagsRefresh((value) => value + 1);
    else if (view === 'authorization') setAuthorizationRefresh((value) => value + 1);
    else if (viewingTasks) setBackgroundTaskRefresh((value) => value + 1);
    else {
      if (view === 'graph') {
        for (const node of graph.nodes) {
          if (node.enabled && (!Object.hasOwn(directoryTopologies, node.id) || expandedDirectories.has(node.id))) {
            discoverDirectories(node.id);
          }
        }
      }
      void refreshAll();
    }
  };

  return (
    <div className="app-shell">
      {sidebarOpen && <button type="button" className="mobile-scrim" aria-label="关闭导航" onClick={() => setSidebarOpen(false)} />}
      <aside id="app-navigation" className={`sidebar ${sidebarOpen ? 'is-open' : ''}`}>
        <div className="brand">
          <span className="brand-mark"><Layers3 size={19} /></span>
          <div><strong>Cubby</strong><span>影格 · 存储编排控制台</span></div>
        </div>
        <nav className="primary-nav" aria-label="主要导航">
          {(Object.keys(VIEW_META) as ViewId[]).map((id) => {
            const item = VIEW_META[id];
            const Icon = item.icon;
            const count = id === 'graph' ? graph.nodes.length
              : id === 'tasks' ? backgroundTasks?.filter((task) =>
                task.type !== 'transfer' && ['running', 'pending'].includes(task.state)).length || undefined
                : undefined;
            return (
              <button key={id} className={view === id ? 'is-active' : ''} aria-current={view === id ? 'page' : undefined} onClick={() => changeView(id)}>
                <Icon size={18} /><span>{item.label}</span>
                {count !== undefined && <small>{count}</small>}
              </button>
            );
          })}
        </nav>
        <div className="sidebar-status">
          <div><i className={online ? 'online' : ''} /><span>Calculate</span><strong>{online ? '在线' : '离线'}</strong></div>
          <span>图修订 #{graph.revision}</span>
        </div>
      </aside>

      <main className="main-shell">
        <header className="topbar">
          <button className="icon-button mobile-menu" onClick={() => setSidebarOpen((value) => !value)}
            aria-label={sidebarOpen ? '关闭导航' : '打开导航'} aria-expanded={sidebarOpen} aria-controls="app-navigation">
            <Menu size={20} />
          </button>
          <span className="page-icon"><PageIcon size={21} aria-hidden="true" /></span>
          <div className="page-heading">
            <h1>{meta.title}</h1>
            <span>{meta.detail}</span>
          </div>
          {view !== 'cleanup' && <div className="topbar-actions">
            {view === 'graph' && <div className="graph-view-switch" role="group" aria-label="节点展示方式">
              <button type="button" aria-pressed={graphView === 'topology'} onClick={() => setGraphView('topology')}>
                <Network size={16} aria-hidden="true" />拓扑
              </button>
              <button type="button" aria-pressed={graphView === 'list'} onClick={() => setGraphView('list')}>
                <List size={17} aria-hidden="true" />列表
              </button>
            </div>}
            <button className="icon-button" onClick={refreshWorkspace} disabled={loading && !hasOwnRefresh}
              title={viewingTasks ? '刷新后台任务' : '刷新数据'} aria-label={viewingTasks ? '刷新后台任务' : '刷新数据'}>
              <RefreshCw size={18} className={loading && !hasOwnRefresh ? 'spin' : ''} />
            </button>
            {view === 'graph' && (
              <button className="primary-button" onClick={() => { setVolumeForNode(null); setNodeDialog(true); }}>
                <CirclePlus size={17} />新建节点
              </button>
            )}
          </div>}
        </header>

        <section className={`workspace view-${view}`} key={view}>
          {view === 'files' ? (
            <CatalogWorkspace refreshVersion={catalogRefresh} />
          ) : view === 'tags' ? (
            <MediaTagsWorkspace refreshVersion={tagsRefresh} />
          ) : view === 'authorization' ? (
            <AuthorizationWorkspace
              refreshVersion={authorizationRefresh}
              onViewNode={(id) => {
                setSelectedEdgeId(null);
                setSelectedDirectory(null);
                setSelectedNodeId(id);
                changeView('graph');
              }}
              onUseVolume={(volume) => {
                setVolumeForNode(volume);
                setNodeDialog(true);
              }}
            />
          ) : loading ? (
            <WorkspaceState kind="loading" title="正在读取工作区…" variant="fill" />
          ) : view === 'graph' ? (
            <GraphWorkspace
              graph={graph}
              graphView={graphView}
              getNodeTaskStatus={getNodeTaskStatus}
              nodes={flowNodes}
              edges={flowEdges}
              statuses={statuses}
              directories={directoryTopologies}
              selectedNode={selectedNode}
              selectedDirectory={selectedDirectory}
              locateTarget={locateTarget}
              onLocated={onLocated}
              focusBranchId={focusBranchId}
              onFocusedBranch={onFocusedBranch}
              selectedEdge={selectedEdge}
              selectedTask={selectedTask}
              status={selectedNode ? statuses[selectedNode.id] : selectedDirectory && selectedTree
                ? directoryStatus(selectedDirectory.node, selectedDirectory.entry, selectedTree, statuses)
                : selectedDirectory ? statuses[selectedDirectory.entry.id] : undefined}
              inventoryRunning={selectedTree?.state === 'running'}
              inventory={selectedInventory}
              inventoryVersion={selectedInventoryVersion}
              backgroundTasks={backgroundTasks}
              working={working}
              onConnect={connectNodes}
              onNodesChange={changeCanvasNodes}
              onNodeDragStop={saveNodePosition}
              onOrganize={organizeGraph}
              hasExpandedDirectories={expandedDirectories.size > 0}
              onCollapseDirectories={() => {
                setExpandedDirectories(new Set());
                setFocusBranchId(null);
                setLocateTarget(null);
                setSelectedDirectory(null);
              }}
              onSelectNode={({ data }) => {
                const owner = data.directory ? graph.nodes.find((item) => item.id === data.directoryRootId) : data.node;
                if (owner) {
                  setFocusBranchId(null);
                  setLocateTarget(null);
                  selectGraphNode(owner, data.directory);
                }
              }}
              onLocateNode={locateGraphNode}
              onSelectListNode={(node, entry) => {
                setFocusBranchId(null);
                setLocateTarget(null);
                selectGraphNode(node, entry);
              }}
              onSelectEdge={selectEdge}
              onPaneClick={() => { setSelectedNodeId(null); setSelectedDirectory(null); setSelectedEdgeId(null); }}
              onDelete={deleteSelection}
              onAdd={() => setNodeDialog(true)}
              onRefresh={loadGraph}
              onIndexLoaded={updateNodeIndexStats}
              onContentLoaded={updateNodeListingStats}
              onAnalysisStarted={refreshDirectoryStats}
              onNodeSaved={async (id, previousId) => {
                await loadGraph({ from: previousId, to: id });
                if (id !== previousId) {
                  setTasks((await api.syncTasks()).tasks);
                }
              }}
              run={run}
            />
          ) : view === 'tasks' ? (
            <BackgroundTaskWorkspace
              tasks={backgroundTasks}
              visible={visibleBackgroundTasks ?? []}
              stale={backgroundTaskError}
              filter={backgroundTaskFilter}
              onFilterChange={setBackgroundTaskFilter}
              graph={graph}
              directories={directoryTopologies}
              onLocateNode={(node, entry) => {
                locateGraphNode(node, entry);
                changeView('graph');
              }}
              onTransferUpdated={async (task) => {
                setTasks((rows) => rows.map((row) => row.id === task.id ? task : row));
                setBackgroundTaskRefresh((value) => value + 1);
              }}
              run={run}
            />
          ) : (
            <CleanupWorkspace category={cleanupTab} onChange={setCleanupTab} revision={cleanupRevision} onDeleted={() => {
              setCleanupRevision((value) => value + 1);
              setDirectoryRefresh((value) => value + 1);
              setCatalogRefresh((value) => value + 1);
              setTagsRefresh((value) => value + 1);
            }}>
              <DuplicateWorkspace
                result={duplicateResult}
                nodeId={duplicateNodeId}
                mediaType={duplicateMediaType}
                onMediaTypeChange={setDuplicateMediaType}
                onCached={setDuplicateResult}
                onNodeChange={(id) => {
                  setDuplicateNodeId(id);
                  setDuplicateResult(null);
                  try { localStorage.setItem('cubby.duplicateNodeId', id); } catch { /* Storage is optional. */ }
                }}
                onPage={(snapshot, offset) => run(async () => {
                  try {
                    setDuplicateResult(await api.duplicatePage(snapshot, offset, duplicateMediaType));
                  } catch (error) {
                    if (!(error instanceof ApiRequestError) || error.status !== 409) throw error;
                    setDuplicateResult(await api.cachedDuplicates(duplicateNodeId, duplicateMediaType));
                  }
                })}
                onCleaned={(page, deletedCount) => {
                  setDuplicateResult(page);
                  if (deletedCount) {
                    setCleanupRevision((value) => value + 1);
                    setDirectoryRefresh((value) => value + 1);
                    setCatalogRefresh((value) => value + 1);
                    setTagsRefresh((value) => value + 1);
                  }
                }}
                working={working}
              />
            </CleanupWorkspace>
          )}
        </section>
      </main>

      <NewNodeDialog
        open={nodeDialog}
        working={working}
        volume={volumeForNode}
        onClose={() => setNodeDialog(false)}
        onOpenAuthorization={() => {
          setNodeDialog(false);
          changeView('authorization');
        }}
        onCreated={async (node, config) => {
          await run(async () => {
            const result = await api.createNode(node, config);
            setGraph((current) => ({
              ...current,
              revision: Math.max(current.revision, result.revision),
              nodes: current.nodes.some((item) => item.id === result.node.id)
                ? current.nodes : [...current.nodes, result.node],
            }));
            setStatuses((current) => ({ ...current, [result.node.id]: result.status }));
            setExpandedDirectories((current) => new Set(current).add(result.node.id));
            setDirectoryRefresh((value) => value + 1);
            setFocusBranchId(result.node.id);
            setSelectedEdgeId(null);
            setSelectedDirectory(null);
            setSelectedNodeId(null);
            setNodeDialog(false);
            changeView('graph');
          }, '节点已创建');
        }}
      />
      {notice && (
        <div className={`toast toast-${notice.kind}`}>
          {notice.kind === 'success' ? <Check size={17} /> : <AlertCircle size={17} />}
          <span>{notice.message}</span>
        </div>
      )}
    </div>
  );
}

const INSPECTOR_WIDTH_KEY = 'cubby.inspectorWidth';

function InspectorResizeHandle() {
  const handleRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);

  const getPanels = () => {
    const layout = handleRef.current?.parentElement;
    const panel = layout?.querySelector<HTMLElement>('#graph-inspector');
    return layout && panel ? { layout, panel } : null;
  };

  useLayoutEffect(() => {
    const panels = getPanels();
    if (!panels) return;
    const { layout, panel } = panels;
    try {
      const saved = Number(localStorage.getItem(INSPECTOR_WIDTH_KEY));
      if (Number.isFinite(saved) && saved > 0) layout.style.setProperty('--inspector-width', `${saved}px`);
    } catch {
      // Resizing still works if browser storage is unavailable.
    }
    const observer = new ResizeObserver(() => {
      const handle = handleRef.current;
      if (!handle || !layout.clientWidth) return;
      handle.setAttribute('aria-valuenow', String(Math.round(panel.offsetWidth / layout.clientWidth * 100)));
      handle.setAttribute('aria-valuetext', `${panel.offsetWidth} 像素`);
    });
    observer.observe(layout);
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);

  const saveWidth = ({ layout, panel }: NonNullable<ReturnType<typeof getPanels>>) => {
    const width = panel.offsetWidth;
    layout.style.setProperty('--inspector-width', `${width}px`);
    try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width)); } catch {}
  };

  return (
    <div
      ref={handleRef}
      className="inspector-resize"
      role="separator"
      aria-label="调整详情面板宽度"
      aria-controls="graph-inspector"
      aria-orientation="vertical"
      tabIndex={0}
      onPointerDown={(event) => {
        const panels = getPanels();
        if (!panels || !event.isPrimary || event.button !== 0) return;
        drag.current = { id: event.pointerId, x: event.clientX, width: panels.panel.offsetWidth };
        panels.layout.dataset.resizing = 'true';
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (!start || start.id !== event.pointerId) return;
        const width = start.width + start.x - event.clientX;
        getPanels()?.layout.style.setProperty('--inspector-width', `${width}px`);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id !== event.pointerId) return;
        drag.current = null;
        const panels = getPanels();
        if (!panels) return;
        delete panels.layout.dataset.resizing;
        if (event.currentTarget.offsetWidth) saveWidth(panels);
      }}
      onKeyDown={(event) => {
        const panels = getPanels();
        if (!panels || drag.current) return;
        const delta = event.key === 'ArrowLeft' ? 32 : event.key === 'ArrowRight' ? -32 : 0;
        if (!delta) return;
        event.preventDefault();
        panels.layout.style.setProperty('--inspector-width', `${panels.panel.offsetWidth + delta}px`);
        saveWidth(panels);
      }}
    />
  );
}

function GraphWorkspace({
  graph,
  graphView,
  getNodeTaskStatus,
  nodes,
  edges,
  statuses,
  directories,
  selectedNode,
  selectedDirectory,
  locateTarget,
  onLocated,
  focusBranchId,
  onFocusedBranch,
  selectedEdge,
  selectedTask,
  status,
  inventoryRunning,
  inventory,
  inventoryVersion,
  backgroundTasks,
  working,
  onConnect,
  onNodesChange,
  onNodeDragStop,
  onOrganize,
  hasExpandedDirectories,
  onCollapseDirectories,
  onSelectNode,
  onLocateNode,
  onSelectListNode,
  onSelectEdge,
  onPaneClick,
  onDelete,
  onAdd,
  onRefresh,
  onIndexLoaded,
  onContentLoaded,
  onAnalysisStarted,
  onNodeSaved,
  run,
}: {
  graph: GraphSnapshot;
  graphView: 'topology' | 'list';
  getNodeTaskStatus: NodeTaskStatus;
  nodes: CanvasNode[];
  edges: Edge[];
  statuses: Record<string, NodeStatus>;
  directories: Record<string, DirectoryTopology>;
  selectedNode: GraphNode | null;
  selectedDirectory: { node: GraphNode; entry: DirectoryEntry } | null;
  locateTarget: string | null;
  onLocated: (id: string) => void;
  focusBranchId: string | null;
  onFocusedBranch: () => void;
  selectedEdge: GraphEdge | null;
  selectedTask?: SyncTask;
  status?: NodeStatus;
  inventoryRunning: boolean;
  inventory: ReturnType<typeof inventoryActivity>;
  inventoryVersion: string;
  backgroundTasks: BackgroundTask[] | null;
  working: boolean;
  onConnect: (connection: Connection) => void;
  onNodesChange: (changes: CanvasNodeChange[]) => void;
  onNodeDragStop: (nodeId: string, position: XYPosition) => Promise<void>;
  onOrganize: () => Promise<void>;
  hasExpandedDirectories: boolean;
  onCollapseDirectories: () => void;
  onSelectNode: (node: CanvasNode) => void;
  onLocateNode: (node: GraphNode, entry?: DirectoryEntry) => void;
  onSelectListNode: (node: GraphNode, entry?: DirectoryEntry) => void;
  onSelectEdge: (id: string) => void;
  onPaneClick: () => void;
  onDelete: () => void;
  onAdd: () => void;
  onRefresh: () => Promise<GraphSnapshot>;
  onIndexLoaded: (database: NodeDatabase) => void;
  onContentLoaded: (content: NodeContent) => void;
  onAnalysisStarted: () => void;
  onNodeSaved: (id: string, previousId: string) => Promise<void>;
  run: (operation: () => Promise<void>, success?: string) => Promise<void>;
}) {
  const [flow, setFlow] = useState<ReactFlowInstance<CanvasNode, Edge> | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [fitRequested, setFitRequested] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const fittedFlow = useRef<typeof flow>(null);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = canvas;
      setCanvasSize((size) => size.width === width && size.height === height ? size : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);
  const overviewBounds = useMemo(() => {
    if (!nodes.length) return null;
    const toggles = new Set(edges.filter(({ type, source, target }) => type === 'directory' && source === target)
      .map(({ source }) => source));
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const node of nodes) {
      const { x, y, width, height } = canvasCardBounds(node);
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + width + (toggles.has(node.id) ? DIRECTORY_TOGGLE_CLEARANCE : 0));
      bottom = Math.max(bottom, y + height);
    }
    return { x: left, y: top, width: right - left, height: bottom - top };
  }, [nodes, edges]);
  const overviewForSize = useCallback((width: number, height: number) => overviewBounds && width && height
    ? getViewportForBounds(overviewBounds, width, height, 0, 1.15,
      { top: width <= 580 ? '22%' : '13%', bottom: '11%', x: '7%' })
    : null, [overviewBounds]);
  const overview = overviewForSize(canvasSize.width, canvasSize.height);
  const fitOverview = useCallback((animate: boolean) => {
    const canvas = canvasRef.current;
    if (!flow || !canvas) return;
    const viewport = overviewForSize(canvas.clientWidth, canvas.clientHeight);
    if (!viewport) return;
    const duration = animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 240 : 0;
    void flow.setViewport(viewport, { duration });
  }, [flow, overviewForSize]);
  useEffect(() => {
    if (graphView !== 'topology' || !flow || !overviewBounds || locateTarget || (fittedFlow.current === flow && !fitRequested)) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        fittedFlow.current = flow;
        if (!fitRequested) {
          fitOverview(false);
          return;
        }
        // Let the canvas settle after the directory inspector changes the grid.
        frame = requestAnimationFrame(() => {
          fitOverview(true);
          setFitRequested(false);
        });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [flow, overviewBounds, fitOverview, fitRequested, locateTarget, graphView]);
  const hasDirectoryMap = nodes.some(({ data }) => Boolean(data.directory));
  const isChildEdge = (edge: Edge) => edge.type === 'directory' && edge.source !== edge.target;
  const hasChildren = edges.some((edge) => edge.source === focusBranchId && isChildEdge(edge));
  const branchToggle = edges.find((edge): edge is DirectoryEdge =>
    edge.type === 'directory' && edge.source === focusBranchId && edge.target === edge.source);
  const waitingForChildren = Boolean(branchToggle?.data?.toggle?.discovering) && !hasChildren;
  useLayoutEffect(() => {
    if (graphView !== 'topology' || !flow || !locateTarget) return;
    const node = nodes.find(({ id }) => id === locateTarget);
    if (!node) return;
    const frame = requestAnimationFrame(() => {
      const canvas = canvasRef.current;
      if (!canvas?.clientWidth || !canvas.clientHeight) return;
      const bounds = canvasCardBounds(node);
      const viewport = getViewportForBounds(bounds, canvas.clientWidth, canvas.clientHeight, 0.16, 0.95, 0.26);
      const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 250;
      fittedFlow.current = flow;
      void flow.setViewport(viewport, { duration });
      onLocated(locateTarget);
    });
    return () => cancelAnimationFrame(frame);
  }, [flow, locateTarget, nodes, onLocated, canvasSize, graphView]);
  useEffect(() => {
    if (graphView !== 'topology' || !flow || !focusBranchId || waitingForChildren) return;
    const frame = requestAnimationFrame(() => {
      const ids = new Set([focusBranchId]);
      for (const edge of flow.getEdges()) {
        if (edge.source === focusBranchId && isChildEdge(edge)) ids.add(edge.target);
        if (ids.size >= 4) break;
      }
      const focused = flow.getNodes().filter(({ id }) => ids.has(id));
      if (focused.length) {
        const bounds = flow.getNodesBounds(focused);
        const { x, y, zoom } = flow.getViewport();
        const canvas = canvasRef.current?.querySelector('.react-flow');
        const visible = canvas && bounds.x * zoom + x >= 24 && bounds.y * zoom + y >= 24
          && (bounds.x + bounds.width) * zoom + x <= canvas.clientWidth - 24
          && (bounds.y + bounds.height) * zoom + y <= canvas.clientHeight - 24;
        if (!visible) void flow.fitView({ nodes: focused, duration: 220, padding: 0.17, maxZoom: 0.95 });
      }
      onFocusedBranch();
    });
    return () => cancelAnimationFrame(frame);
  }, [flow, focusBranchId, onFocusedBranch, waitingForChildren, graphView]);
  return (
    <div className="graph-layout">
      <div className="graph-canvas" ref={canvasRef}>
        <div className="graph-map-layer" inert={graphView !== 'topology'} aria-hidden={graphView !== 'topology'}>
        <div className="graph-toolbar">
          <div className="graph-legend">
            <span>来源 <ArrowRight size={19} aria-hidden="true" /> 目标</span>
            <span className="graph-legend-caption">同步方向</span>
            {hasDirectoryMap && (
              <span className="graph-directory-legend"><i aria-hidden="true" />父子目录</span>
            )}
          </div>
          {nodes.length > 0 && <GraphNodeSearch nodes={graph.nodes} statuses={statuses} directories={directories}
            onLocate={onLocateNode} />}
          <div className="graph-toolbar-actions">
            {nodes.length > 0 && <button type="button" className="ghost-button graph-collapse-button"
              title="收起全部子节点" aria-label="收起全部子节点" disabled={!hasExpandedDirectories}
              onClick={() => {
                onCollapseDirectories();
                setFitRequested(true);
              }}>
              <ListCollapse size={16} aria-hidden="true" /><span>收起全部子节点</span>
            </button>}
            {nodes.length > 0 && <button className="ghost-button" title="整理视图" aria-label="整理视图" disabled={working || organizing}
              onClick={async () => {
                setOrganizing(true);
                try { await onOrganize(); setFitRequested(true); }
                finally { setOrganizing(false); }
              }}>
              <LayoutGrid size={16} aria-hidden="true" /><span>整理视图</span>
            </button>}
          </div>
        </div>
        {nodes.length ? (
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onInit={setFlow}
            onConnect={onConnect}
            onNodesChange={onNodesChange}
            onNodeDragStop={(_, node) => void onNodeDragStop(node.id, node.position)}
            onNodeClick={(_, node) => onSelectNode(node)}
            onEdgeClick={(_, edge) => { if (edge.type === 'syncTask') onSelectEdge(edge.id); }}
            onPaneClick={onPaneClick}
            nodesDraggable={!organizing}
            panOnScroll
            zoomOnScroll={false}
            minZoom={Math.min(0.16, overview?.zoom ?? 0.16)}
            maxZoom={1.5}
            proOptions={{ hideAttribution: true }}
          >
            <Background color="#cfd2ca" gap={24} size={1} variant={BackgroundVariant.Dots} />
            <Controls showInteractive={false} showFitView={false}>
              <ControlButton title="适应视图" aria-label="适应视图" onClick={() => fitOverview(true)}>
                <Expand aria-hidden="true" />
              </ControlButton>
            </Controls>
          </ReactFlow>
        ) : (
          <WorkspaceState variant="fill"
            icon={Network}
            title="还没有存储节点"
            detail="添加第一个存储来源"
            action={<button className="primary-button" onClick={onAdd}><CirclePlus size={16} />新建节点</button>}
          />
        )}
        </div>
        {graphView === 'list' && <GraphNodeList graph={graph} directories={directories} statuses={statuses} getTaskStatus={getNodeTaskStatus}
          selectedId={selectedNode?.id ?? selectedDirectory?.entry.id} onAdd={onAdd}
          onSelect={(node, entry) => {
            onSelectListNode(node, entry);
            if (window.matchMedia('(max-width: 760px)').matches) {
              requestAnimationFrame(() => document.getElementById('graph-inspector')?.scrollIntoView({ block: 'start' }));
            }
          }} />}
      </div>

      <InspectorResizeHandle />
      <aside id="graph-inspector" className="inspector">
        {selectedNode || selectedDirectory ? (
          <NodeInspector
            key={selectedNode?.id ?? selectedDirectory!.entry.id}
            node={selectedNode ?? asDirectoryNode(selectedDirectory!.node, selectedDirectory!.entry)}
            directory={Boolean(selectedDirectory)}
            status={status}
            inventoryRunning={inventoryRunning}
            inventory={inventory}
            inventoryVersion={inventoryVersion}
            backgroundTasks={backgroundTasks}
            working={working}
            onLocate={() => {
              if (selectedDirectory) {
                onLocateNode(selectedDirectory.node, selectedDirectory.entry);
              } else if (selectedNode) {
                onLocateNode(selectedNode);
              }
              if (window.matchMedia('(max-width: 760px)').matches) {
                canvasRef.current?.scrollIntoView({ block: 'start' });
              }
            }}
            onRefresh={onRefresh}
            onIndexLoaded={onIndexLoaded}
            onContentLoaded={onContentLoaded}
            onAnalysisStarted={onAnalysisStarted}
            onSaved={onNodeSaved}
            onDelete={onDelete}
            run={run}
          />
        ) : selectedEdge ? (
          <SyncTaskInspector edge={selectedEdge} task={selectedTask} graph={graph} working={working} onDelete={onDelete} />
        ) : (
          <WorkspaceState variant="fill" icon={Network} title={graphView === 'list' ? '选择节点' : '选择节点或连线'} />
        )}
      </aside>
    </div>
  );
}

function SyncTaskInspector({ edge, task, graph, working, onDelete }: {
  edge: GraphEdge;
  task?: SyncTask;
  graph: GraphSnapshot;
  working: boolean;
  onDelete: () => void;
}) {
  const nodeName = (id: string) => graph.nodes.find((node) => node.id === id)?.name || id;
  return (
    <div className="inspector-content">
      <div className="inspector-kicker">节点连线</div>
      <div className="inspector-title"><GitBranch size={19} /><h2>传输任务详情</h2></div>
      {task ? (
        <dl className="property-list">
          <div><dt>状态</dt><dd><span className={`status-chip state-${task.state}`}><i />{stateLabel(task.state)}</span></dd></div>
          <div><dt>任务 ID</dt><dd><code>{task.id}</code></dd></div>
          <div><dt>来源节点</dt><dd>{nodeName(task.sourceNodeId)}</dd></div>
          <div><dt>目标节点</dt><dd>{nodeName(task.targetNodeId)}</dd></div>
          <div><dt>来源路径</dt><dd>{task.sourcePath || (task.state === 'draft' ? '未指定' : '全部文件')}</dd></div>
          <div><dt>目标路径</dt><dd>{task.targetPath || (task.state === 'draft' ? '未指定' : '保持相对路径')}</dd></div>
          <div><dt>创建时间</dt><dd>{formatTime(task.createdAt)}</dd></div>
          <div><dt>更新时间</dt><dd>{formatTime(task.updatedAt)}</dd></div>
          {Object.entries(task.progress).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
          {task.error && <div><dt>错误</dt><dd>{String(task.error.message || JSON.stringify(task.error))}</dd></div>}
        </dl>
      ) : <p className="muted">暂未读取到此连线的传输任务，可以刷新数据后重试。</p>}
      <dl className="property-list">
        <div><dt>同步模式</dt><dd>{edge.policy.mode === 'append' ? '仅追加' : edge.policy.mode}</dd></div>
        <div><dt>重复文件</dt><dd>{edge.policy.duplicate === 'skip' ? '跳过' : '报错'}</dd></div>
        <div><dt>路径冲突</dt><dd>{edge.policy.conflict === 'rename' ? '重命名' : '报错'}</dd></div>
      </dl>
      <button className="danger-button full-width" disabled={working} onClick={onDelete}><Trash2 size={16} />删除连线</button>
    </div>
  );
}

function NodeInspector({
  node,
  directory,
  status,
  inventoryRunning,
  inventory,
  inventoryVersion,
  backgroundTasks,
  working,
  onLocate,
  onRefresh,
  onIndexLoaded,
  onContentLoaded,
  onAnalysisStarted,
  onSaved,
  onDelete,
  run,
}: {
  node: GraphNode;
  directory: boolean;
  status?: NodeStatus;
  inventoryRunning: boolean;
  inventory: ReturnType<typeof inventoryActivity>;
  inventoryVersion: string;
  backgroundTasks: BackgroundTask[] | null;
  working: boolean;
  onLocate: () => void;
  onRefresh: () => Promise<GraphSnapshot>;
  onIndexLoaded: (database: NodeDatabase) => void;
  onContentLoaded: (content: NodeContent) => void;
  onAnalysisStarted: () => void;
  onSaved: (id: string, previousId: string) => Promise<void>;
  onDelete: () => void;
  run: (operation: () => Promise<void>, success?: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(node.name);
  const [id, setId] = useState(node.id);
  const [role, setRole] = useState<NodeRole>(node.role);
  const [root, setRoot] = useState(status?.root || '');
  const [content, setContent] = useState<NodeContent | null>(null);
  const [database, setDatabase] = useState<NodeDatabase | null>(null);
  const [pageIndex, setPageIndex] = useState<NodeDatabase | null>(null);
  const [pageStarts, setPageStarts] = useState([0]);
  const [publishing, setPublishing] = useState(false);
  const [panelLoading, setPanelLoading] = useState(true);
  const [panelError, setPanelError] = useState('');
  const [downloadPhotosOriginal, setDownloadPhotosOriginal] = useState(false);
  const [selectedPhoto, setSelectedPhoto] = useState<CatalogFile | null>(null);
  const photos = node.type === 'photos';
  const panelRequest = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const [analyses, setAnalyses] = useState<MediaAnalyses>({ image: null, video: null });
  const [analysisApiReady, setAnalysisApiReady] = useState(false);
  const [legacyAnalysis, setLegacyAnalysis] = useState<MediaAnalysisStatus | null>(null);
  const analysisTaskActive = (backgroundTasks ?? []).some((task) => task.nodeId === node.id
    && task.type === 'media_analysis' && (task.state === 'pending' || task.state === 'running'));
  const analyzing = legacyAnalysis?.state === 'running'
    || analysisTaskActive || Object.values(analyses).some((analysis) => analysis?.state === 'running');
  const pendingTypes = new Set(database?.pendingMediaTypes);

  const loadFilePanel = useCallback(async (path?: string, starts = [0], save = false, cached = false) => {
    const request = ++panelRequest.current;
    const isCurrent = () => panelRequest.current === request;
    setPanelLoading(true);
    setPanelError('');
    try {
      const nextContent = await api.nodeContent(node.id, path, starts[starts.length - 1], save, cached);
      if (!isCurrent()) return;
      setContent((previous) => !save && previous?.path === nextContent.path && !nextContent.inventoryTaskId
        ? { ...nextContent, inventoryTaskId: previous.inventoryTaskId } : nextContent);
      setPageStarts(starts);
      setPageIndex(null);
      if (listRef.current) listRef.current.scrollTop = 0;
      onContentLoaded(nextContent);
    } catch (error) {
      if (isCurrent()) setPanelError(error instanceof Error && error.name === 'TimeoutError'
        ? '目录读取超时，请刷新重试。'
        : error instanceof Error ? error.message : '无法读取节点文件');
    } finally {
      if (isCurrent()) setPanelLoading(false);
    }
  }, [node.id, onContentLoaded]);

  useEffect(() => {
    setName(node.name);
    setRole(node.role);
    setRoot(status?.root || '');
  }, [node.name, node.role, status?.root]);

  useEffect(() => {
    void loadFilePanel();
    return () => { panelRequest.current++; };
  }, [loadFilePanel]);
  const savedPageTask = backgroundTasks?.find(({ id }) => id === content?.inventoryTaskId);
  const pageTask = savedPageTask ? backgroundTasks?.find((task) => isInventoryTask(task)
    && task.nodeId === savedPageTask.nodeId && task.state !== 'cancelled' && task.state !== 'draft') ?? savedPageTask : undefined;
  const taskFinished = pageTask?.state === 'completed' ? pageTask.id : undefined;
  const [indexRefresh, setIndexRefresh] = useState(0);
  const refreshPageIndex = () => setIndexRefresh((value) => value + 1);
  const analysisFinished = Object.values(analyses).map((item) => item?.state).join(':');
  useEffect(() => {
    if (!content) return;
    if (content.inventory) {
      const legacy = content.inventory;
      const pendingMediaTypes = [...new Set(legacy.files.flatMap((file) =>
        file.analysisEligible && file.mediaType && !file.index.clipVectors ? [file.mediaType] : []))];
      const indexed = { ...legacy, pendingMediaTypes };
      setPageIndex(indexed);
      if (indexed.nodeId === node.id) setDatabase(indexed);
      return;
    }
    const controller = new AbortController();
    const paths = content.entries.map((entry) => node.type === 'folder' && content.path !== content.root ? entry.name : entry.path);
    void api.nodeContentIndex(content.inventoryNodeId, paths, controller.signal).then((updated) => {
      if (controller.signal.aborted) return;
      setPageIndex(updated);
      if (updated.nodeId === node.id) setDatabase(updated);
      if (updated.exists) onIndexLoaded(updated);
    }).catch(() => {});
    return () => controller.abort();
  }, [analysisFinished, content, indexRefresh, inventoryVersion, node.id, node.type, onIndexLoaded, taskFinished]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const { analyses: next, analysis: legacy } = await api.mediaAnalysisStatus(node.id);
        if (cancelled) return;
        setAnalysisApiReady(Boolean(next));
        setLegacyAnalysis(next ? null : legacy ?? null);
        if (next) setAnalyses(next);
        if (analysisTaskActive || legacy?.state === 'running' || (next && Object.values(next).some((analysis) => analysis?.state === 'running'))) {
          timer = setTimeout(read, 1200);
        }
      } catch {
        if (analyzing && !cancelled) timer = setTimeout(read, 2500);
      }
    };
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [analysisTaskActive, analyzing, node.id]);

  const startAnalysis = (mediaType: keyof MediaAnalyses, retry: boolean) => void run(async () => {
    const { analysis: next } = await api.startMediaAnalysis(node.id, mediaType, retry, photos && downloadPhotosOriginal);
    onAnalysisStarted();
    setAnalyses((previous) => ({ ...previous, [mediaType]: next }));
  });

  const save = () => run(async () => {
    const { node: updated } = await api.updateNode(node.id, directory ? { name, role } : { id: id.trim(), name, role });
    if (!directory && node.type === 'folder' && root && root !== status?.root) {
      await api.configureNode(updated.id, { root });
    }
    await onSaved(updated.id, node.id);
    setEditing(false);
  }, '节点设置已保存');

  const parentPath = (() => {
    if (!content || content.path === content.root) return null;
    const separator = content.path.lastIndexOf('/');
    if (separator < 0) return content.root;
    const parent = content.path.slice(0, separator);
    return parent.length >= content.root.length ? parent : content.root;
  })();
  const browsingChild = Boolean(content && content.path !== content.root);
  const visibleDatabase = pageIndex;
  const databaseByPath = useMemo(
    () => new Map((visibleDatabase?.files || []).map((file) => [file.path, file])),
    [visibleDatabase],
  );
  const connectionState = node.enabled ? status?.state || 'unknown' : 'disabled';
  const pageTaskError = pageTask && ['failed', 'interrupted'].includes(pageTask.state) ? pageTask.error : content?.inventoryError;

  return (
    <div className="inspector-content">
      <div className="inspector-kicker">{providerNames[node.type]}</div>
      <div className="inspector-title">
        <span className="provider-badge" data-provider={node.type}><ProviderIcon type={node.type} size={node.type === 'baidu' ? 32 : 19} /></span>
        <div><h2>{node.name}</h2><code>{node.id}</code></div>
        <button type="button" className="ghost-button inspector-locate" onClick={onLocate} title="在节点图中居中显示">
          <Crosshair size={15} aria-hidden="true" />定位
        </button>
        <button className="icon-button" onClick={() => setEditing((value) => !value)} title="编辑节点" aria-expanded={editing}>
          <Settings2 size={17} />
        </button>
      </div>
      <div className={`status-line state-${connectionState}`}>
        <i aria-hidden="true" />
        <span>{stateLabel(connectionState)} · {photos ? '只读' : roleLabel(node.role)}</span>
        {status?.root && <code title={status.root}>{status.root}</code>}
      </div>
      {photos && node.enabled && connectionState === 'unauthorized' && (
        <button type="button" className="secondary-button" disabled={working}
          onClick={() => void run(async () => {
            const next = await api.systemPhotos(true);
            if (next.state !== 'ready') throw new Error(next.error);
            await onRefresh();
            await loadFilePanel();
          })}><KeyRound size={15} />授权访问系统图库</button>
      )}

      {editing && (
        <div className="inspector-settings">
        <form className="form-stack compact-form" onSubmit={(event) => {
          event.preventDefault();
          if (!working) void save();
        }}>
          <label><span>名称</span><input value={name} onChange={(event) => setName(event.target.value)} /></label>
          <label><span>节点 ID</span><input required readOnly={directory || photos} maxLength={128} value={id}
            autoComplete="off" spellCheck={false} onChange={(event) => setId(event.target.value)} /></label>
          <label><span>角色</span>
            <select value={role} disabled={photos} onChange={(event) => setRole(event.target.value as NodeRole)}>
              <option value="source">输入</option>
              <option value="both">双向</option>
              <option value="sink">输出</option>
            </select>
          </label>
          {node.type === 'folder' && (
            <label><span>根目录</span><input readOnly={directory} value={root} onChange={(event) => setRoot(event.target.value)} /></label>
          )}
          <div className="form-actions">
            <button type="button" className="ghost-button" onClick={() => setEditing(false)}>取消</button>
            <button type="submit" className="primary-button" disabled={!name.trim() || !id.trim() || working}>保存</button>
          </div>
        </form>
        <div className="inspector-actions">
          <button className="ghost-button full-width" onClick={() => void run(async () => {
            await api.updateNode(node.id, { enabled: !node.enabled });
            await onRefresh();
          }, node.enabled ? '节点已停用' : '节点已启用')}>
            {node.enabled ? '停用节点' : '启用节点'}
          </button>
          {!directory && <button className="danger-button full-width" onClick={onDelete}><Trash2 size={16} />删除节点</button>}
        </div>
        </div>
      )}
        <section className="node-panel" aria-labelledby="node-files-heading">
          <h3 id="node-files-heading">文件清单与媒体分析</h3>
          <div className="node-panel-toolbar">
            <button
              className="icon-button"
              title="返回上一级"
              disabled={parentPath === null || panelLoading}
              onClick={() => void loadFilePanel(parentPath || undefined)}
            ><ChevronLeft size={16} /></button>
            <code title={content?.path || content?.root}>{photos ? '系统图库' : content?.path || content?.root || '根目录'}</code>
            <button className="icon-button" title="刷新目录并保存清单变更" disabled={panelLoading} onClick={() => void loadFilePanel(content?.path, [0], true)}>
              <RefreshCw size={15} className={panelLoading ? 'spin' : ''} />
            </button>
          </div>
          {!browsingChild && inventory.text && <div className="index-analysis" role={inventory.error && !inventory.usingSaved ? 'alert' : 'status'}>
            <strong>{inventory.text}</strong>
            {inventory.detail && <small>{inventory.detail}</small>}
            {inventory.error && <small>{inventory.error}</small>}
          </div>}
          {pageTask && ['pending', 'running'].includes(pageTask.state) && (
            <div className="index-analysis" role="status"><strong>{pageTask.phase || '正在保存目录清单'}{pageTask.progress ? ` · ${pageTask.progress.done} 项` : ''}</strong></div>
          )}
          {pageTaskError && (
            <div className="panel-message is-error" role="alert"><AlertCircle size={17} /><span>清单保存失败：{pageTaskError}</span></div>
          )}
          {!database?.exists && !inventoryRunning && pageTaskError && content?.root === content?.path && (
            <div className="index-actions">
              <button className="secondary-button" disabled={working || analyzing || status?.state !== 'ready'}
                onClick={() => void run(async () => {
                  await api.updateNodeDatabase(node.id);
                  refreshPageIndex();
                }, '文件清单已保存')}>
                <Database size={14} />{photos ? '扫描并保存图库清单' : '扫描并保存清单与 MD5'}
              </button>
            </div>
          )}
          {visibleDatabase?.exists && (
            <div className="unified-index-bar"><div className="index-counts">
              <span><strong>{visibleDatabase.summary.files}</strong> 清单文件</span>
              {!photos && <span><strong>{visibleDatabase.summary.fingerprintedFiles}</strong> 有 MD5 的文件</span>}
              <span><strong>{visibleDatabase.summary.embeddingVectors}</strong> CLIP 向量</span>
              <span><strong>{visibleDatabase.summary.tags}</strong> 媒体标签</span>
            </div></div>
          )}
          {!browsingChild && database?.exists && (
            <div className="unified-index-bar">
              <div className="index-actions">
                <button
                  className="secondary-button"
                  disabled={working || analyzing || inventoryRunning || status?.state !== 'ready'}
                  onClick={() => void run(async () => {
                    await api.updateNodeDatabase(node.id);
                    refreshPageIndex();
                  }, '文件清单已更新')}
                >
                  <Database size={14} />{photos ? '重新扫描图库' : '重新扫描（清单与 MD5）'}
                </button>
                {(['image', 'video'] as const).map((mediaType) => (
                <button key={mediaType}
                  className="secondary-button"
                  title={photos ? '超过 300 MB 的文件不分析' : '只分析当前目录中不超过 300 MB 的文件'}
                  disabled={working || analyzing || !analysisApiReady || !database.exists || status?.state !== 'ready'
                    || !pendingTypes.has(mediaType)}
                  onClick={() => startAnalysis(mediaType, false)}
                >
                  {mediaType === 'image' ? <FileImage size={14} /> : <Film size={14} />}
                  {mediaType === 'image' ? '分析图片（CLIP 向量与标签）' : '分析视频（CLIP 向量与标签）'}
                </button>
                ))}
              </div>
              {photos && (
                <label className="photos-download-option">
                  <input type="checkbox" checked={downloadPhotosOriginal} disabled={working || analyzing}
                    onChange={(event) => setDownloadPhotosOriginal(event.target.checked)} />
                  允许分析时从 iCloud 下载原件
                </label>
              )}
              {!analysisApiReady && legacyAnalysis?.state === 'running' && (
                <div className="index-analysis" role="status">
                  <span>旧版媒体任务运行中 · {legacyAnalysis.succeeded + legacyAnalysis.failures.length} / {legacyAnalysis.total}</span>
                </div>
              )}
              {(['image', 'video'] as const).map((mediaType) => {
                const analysis = analyses[mediaType];
                if (!analysis) return null;
                const active = analysis.state === 'running';
                const label = mediaType === 'image' ? '图片' : '视频';
                return (
                <div className="index-analysis" key={mediaType}>
                  <div className="index-analysis-status" role="status">
                    <strong>{active ? ({
                      waiting: '等待分析名额',
                      downloading: photos ? '正在读取系统图库媒体' : mediaType === 'image' ? '正在下载图片预览' : '正在下载视频',
                      analyzing: `正在分析${label}`,
                      publishing: '分析结果已保存，正在回传数据库',
                    }[analysis.phase || 'analyzing']) : `${label}分析${analysis.state === 'interrupted' ? '已中断' : '结束'}`}</strong>
                    {analysis.phase !== 'waiting' && <span>{analysis.succeeded} 成功 · {analysis.failures.length} 失败 / {analysis.total} 项</span>}
                  </div>
                  {active && analysis.phase !== 'waiting' && <progress aria-label={`${label}分析进度`} max={Math.max(1, analysis.total)} value={analysis.succeeded + analysis.failures.length} />}
                  {analysis.current && <small title={analysis.current}>{analysis.current.split(/[\\/]/).pop()}</small>}
                  {analysis.error && <small>{analysis.error}</small>}
                  {analysis.failures.length > 0 && (
                    <details>
                      <summary>查看失败文件（{analysis.failures.length}）</summary>
                      <ul>{analysis.failures.map((file) => <li key={file.id} title={file.path}>{file.path.split(/[\\/]/).pop()}：{file.message}</li>)}</ul>
                    </details>
                  )}
                  {!active && analysis.failures.length > 0 && pendingTypes.has(mediaType) && <button className="secondary-button" disabled={working || analyzing || status?.state !== 'ready'} onClick={() => startAnalysis(mediaType, true)}>重试失败{label}</button>}
                </div>
                );
              })}
              {database.cloudSync && !analyzing && (
                <div className="index-analysis index-cloud">
                  {publishing
                    ? <span role="status">正在回传并校验节点数据库，请稍候。</span>
                    : <span>{database.cloudSyncReadiness === 'inventory' ? '文件清单未确认，暂不回传。'
                      : database.cloudSyncReadiness === 'md5' ? 'MD5 尚未齐全，暂不回传。'
                      : database.cloudSyncReadiness === 'media' ? 'CLIP 与标签尚未全部完成，暂不回传。'
                      : database.cloudSync === 'error' ? `结果已保存在本机，${node.type === 'baidu' ? '回传网盘' : '写回原目录'}失败。`
                      : `节点数据已齐全，等待${node.type === 'baidu' ? '回传网盘' : '写回原目录'}。`}</span>}
                  {!publishing && database.cloudSyncError && (
                    <span role="status">
                      {database.cloudSyncError.step}：{database.cloudSyncError.message}
                      {database.cloudSyncError.errno != null ? `（百度错误码 ${database.cloudSyncError.errno}）`
                        : database.cloudSyncError.httpStatus ? `（HTTP ${database.cloudSyncError.httpStatus}）`
                          : database.cloudSyncError.code ? `（${database.cloudSyncError.code}）` : ''}
                    </span>
                  )}
                  {database.cloudSyncReadiness === 'ready' && <button className="secondary-button" disabled={publishing || working || status?.state !== 'ready'} onClick={() => void run(async () => {
                    setPublishing(true);
                    try {
                      await api.publishNodeIndex(node.id);
                      refreshPageIndex();
                    } finally {
                      setPublishing(false);
                    }
                  })}>{publishing ? '正在回传…' : database.cloudSync === 'error' ? '重试回传' : '回传节点数据'}</button>}
                </div>
              )}
            </div>
          )}
          {content?.cached && (browsingChild || !inventory.usingSaved) && (
            <div className="panel-message is-cached"><AlertCircle size={17} /><span>正在查看本机保存的文件清单。{status?.error ? ` ${status.error}。` : ' 暂时无法读取实时目录。'}</span></div>
          )}
          {panelError && (
            <div className="panel-message is-error" role="alert"><AlertCircle size={17} /><span>{panelError}</span></div>
          )}
          {content && (pageStarts.length > 1 || content.nextStart !== null) && (
            <nav className="ui-pagination node-file-pagination" aria-label="文件清单分页">
              <button type="button" className="ghost-button" disabled={panelLoading || pageStarts.length === 1}
                onClick={() => void loadFilePanel(content.path, pageStarts.slice(0, -1), false, content.cached)}>上一页</button>
              <span role="status">{panelLoading ? '正在读取…' : `第 ${pageStarts.length} 页`}</span>
              <button type="button" className="ghost-button" disabled={panelLoading || content.nextStart === null}
                onClick={() => content.nextStart !== null && void loadFilePanel(content.path, [...pageStarts, content.nextStart], false, content.cached)}>下一页</button>
            </nav>
          )}
          {panelLoading && !content ? (
            <div className="panel-message"><LoaderCircle className="spin" size={17} /><span>{photos ? '正在读取系统图库' : '正在读取目录'}</span></div>
          ) : content?.entries.length ? (
            <div className="unified-file-list" ref={listRef} aria-busy={panelLoading}>
              <div className={`unified-file-head${photos ? ' is-photos' : ''}`}>
                <span />
                <span>名称</span>
                {!photos && <span>MD5 指纹</span>}
                <span>CLIP 向量数</span>
                <span>媒体标签</span>
                <span />
              </div>
              {content.entries.map((entry) => {
                const record = databaseByPath.get(browsingChild && node.type === 'folder' ? entry.name : entry.path);
                return (
                  <button
                    key={entry.path}
                    className={`unified-file-row${photos ? ' is-photos' : ''}`}
                    disabled={panelLoading || (entry.kind !== 'directory' && !(photos && entry.mediaType && record))}
                    onClick={() => {
                      if (entry.kind === 'directory') void loadFilePanel(entry.path);
                      else if (photos && entry.mediaType && record) setSelectedPhoto({
                        id: record.id, nodeId: node.id, nodePath: node.name, sourceType: 'photos',
                        path: entry.path, name: entry.name, size: entry.size, modifiedAt: entry.modifiedAt,
                        mediaType: entry.mediaType, clipVectors: record.index.clipVectors,
                        clipModels: record.index.clipModels, tags: record.index.tags.map(({ name }) => name),
                      });
                    }}
                    title={photos ? entry.name : entry.path}
                  >
                    <FileRowThumbnail
                      key={`${node.id}:${entry.modifiedAt}:${entry.size}:${entry.thumbnailUrl}`}
                      kind={entry.kind}
                      mediaType={entry.mediaType}
                      src={entry.mediaType && (entry.thumbnailUrl || node.type !== 'baidu')
                        ? nodeThumbnailUrl(node.id, entry.path, entry.thumbnailUrl)
                        : null}
                    />
                    <span className="unified-file-name">
                      <strong>{entry.name}</strong>
                      <small>{entry.kind === 'directory' ? '文件夹' : photos ? formatTime(entry.modifiedAt) : `${formatBytes(entry.size)} · ${formatTime(entry.modifiedAt)}`}</small>
                    </span>
                    {!photos && <code title={record?.md5 || entry.md5 || ''}>{(record?.md5 || entry.md5)?.slice(0, 8) || '—'}</code>}
                    <span className={record?.index.clipVectors ? 'has-index' : ''}>
                      {record?.index.clipVectors || '—'}
                    </span>
                    <span className="unified-file-tags" title={record?.index.tags.map((tag) => tag.name).join('、') || ''}>
                      {record?.index.tags.length
                        ? record.index.tags.slice(0, 2).map((tag) => tag.name).join('、')
                        : '—'}
                    </span>
                    {entry.kind === 'directory' ? <ChevronRight size={15} /> : <span />}
                  </button>
                );
              })}
            </div>
          ) : content && !panelLoading ? (
            <div className="panel-message"><ProviderIcon type={node.type} /><span>{photos ? '系统图库没有照片或视频' : '此目录为空'}</span></div>
          ) : null}
        </section>
      {selectedPhoto && <FileDetails file={selectedPhoto} nodeName={node.name} onClose={() => setSelectedPhoto(null)} />}
    </div>
  );
}

function FileRowThumbnail({ kind, mediaType, src }: {
  kind: string;
  mediaType: NodeContentEntry['mediaType'];
  src: string | null;
}) {
  const [status, setStatus] = useState<'pending' | 'loaded' | 'failed'>('pending');
  const Icon = kind === 'directory' ? Folder
    : mediaType === 'video' ? Film
    : mediaType === 'image' ? FileImage
    : File;
  return (
    <span className="node-file-icon file-row-thumbnail" aria-hidden="true">
      {status !== 'loaded' && <Icon size={16} />}
      {src && status !== 'failed' && (
        <img
          className={status === 'loaded' ? 'is-loaded' : undefined}
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('failed')}
        />
      )}
      {mediaType === 'video' && status === 'loaded' && (
        <span className="file-row-play"><Play size={9} fill="currentColor" /></span>
      )}
    </span>
  );
}

const taskTitles: Record<BackgroundTask['type'], string> = {
  cloud_inventory: '获取网盘文件信息',
  inventory: '扫描本地文件',
  fingerprint: '获取或计算 MD5',
  duplicates: '扫描重复文件',
  cleanup: '存储清理检查',
  media_analysis: '计算 CLIP 与智能分类',
  publish: '回传节点数据库',
  restore: '检查网盘数据库副本',
  media_import: '导入媒体分析结果',
  transfer: '节点间传输',
  environment: '安装算法环境',
};

function BackgroundTaskWorkspace({
  tasks,
  visible,
  stale,
  filter,
  onFilterChange,
  graph,
  directories,
  onLocateNode,
  onTransferUpdated,
  run,
}: {
  tasks: BackgroundTask[] | null;
  visible: BackgroundTask[];
  stale: boolean;
  filter: TaskFilter;
  onFilterChange: (filter: TaskFilter) => void;
  graph: GraphSnapshot;
  directories: Record<string, DirectoryTopology>;
  onLocateNode: (node: GraphNode, entry?: DirectoryEntry) => void;
  onTransferUpdated: (task: SyncTask) => Promise<void>;
  run: (operation: () => Promise<void>, success?: string) => Promise<void>;
}) {
  const locations = useMemo(() => {
    const nodes = new Map<string, { node: GraphNode; entry?: DirectoryEntry }>();
    for (const node of graph.nodes) {
      nodes.set(node.id, { node });
      for (const entry of directories[node.id]?.entries ?? []) nodes.set(entry.id, { node, entry });
    }
    return nodes;
  }, [graph.nodes, directories]);
  const renderNode = (id: string | null, fallback?: string | null) => {
    const target = id ? locations.get(id) : undefined;
    const name = target?.entry ? target.entry.label ?? target.entry.name
      : target?.node.name ?? fallback ?? id ?? '全部节点';
    return target ? (
      <button type="button" className="task-node-link" title={`在节点图中定位：${name}`}
        onClick={() => onLocateNode(target.node, target.entry)}>{name}</button>
    ) : <span title={name}>{name}</span>;
  };
  return (
    <div className="ui-workspace background-tasks">
      <div className="ui-toolbar">
        <div className="ui-options" role="group" aria-label="按状态筛选任务">
          {TASK_FILTERS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={filter === id} onClick={() => onFilterChange(id)}>{label}</button>
          ))}
        </div>
        {tasks && <span className="ui-meta" role="status">{visible.length} 个任务{stale && ' · 更新失败'}</span>}
      </div>
      {visible.length ? (
        <div className="ui-table-surface">
          <table className="ui-table task-table">
            <thead><tr><th>任务</th><th>对象</th><th>进度</th><th>状态</th><th>进程 / 线程</th><th>更新时间</th><th aria-label="操作" /></tr></thead>
            <tbody>
              {visible.map((task) => {
                const progress = task.progress;
                const active = task.state === 'running' || task.state === 'pending';
                return (
                <tr key={task.id}>
                  <td>
                    <strong>{task.type === 'media_analysis' && task.mediaType
                      ? `计算${task.mediaType === 'image' ? '图片' : '视频'} CLIP 与标签`
                      : task.cleanupCategory ? `检查${cleanupCategoryNames[task.cleanupCategory]}` : taskTitles[task.type]}</strong>
                    {task.minBytes != null && <div className="task-subline">最小 {formatBytes(task.minBytes)}</div>}
                    {task.mediaType && <div className="task-subline">{task.mediaType === 'image' ? '图片' : '视频'}</div>}
                    {task.type === 'transfer' && active && <div className="task-subline">手动状态</div>}
                  </td>
                  <td>
                    <div className="flow-label">
                      {renderNode(task.nodeId, task.nodeName)}
                      {task.targetNodeId && <><ArrowRight size={14} aria-label="到" />{renderNode(task.targetNodeId)}</>}
                    </div>
                    {task.current && <div className="task-subline task-path" title={task.current}>{task.current}</div>}
                  </td>
                  <td>
                    {progress && <div className="task-count">
                      {progress.done.toLocaleString('zh-CN')}{progress.total != null && ` / ${progress.total.toLocaleString('zh-CN')}`} {progress.unit}
                    </div>}
                    {task.phase && <div className="task-subline">{task.phase}</div>}
                    {active && progress?.total != null && progress.total > 0 && (
                      <progress aria-label={taskTitles[task.type] + '进度'} value={progress.done} max={progress.total} />
                    )}
                    {task.error && <div className="task-subline task-error">{task.error}</div>}
                    {!progress && !task.phase && !task.error && <span className="task-subline">—</span>}
                  </td>
                  <td><span className={`status-chip state-${task.state}`}><i />{stateLabel(task.state)}</span></td>
                  <td className="task-execution">
                    {task.execution ? <>
                      <div title="Calculate 服务的进程 ID">PID {task.execution.processId}</div>
                      <div title="Node.js 线程 ID，0 表示主线程">Node 线程 {task.execution.threadId}</div>
                      {task.clipExecution && <div className="task-subline" title="最近执行该任务的 CLIP 子进程及其系统线程">
                        <div>CLIP PID {task.clipExecution.processId}</div>
                        <div>CLIP 线程 {task.clipExecution.threadId ?? '—'}</div>
                      </div>}
                    </> : <span title="未记录执行信息">—</span>}
                  </td>
                  <td><time dateTime={task.updatedAt}>{formatTime(task.updatedAt)}</time></td>
                  <td className="row-actions">
                    {task.type === 'transfer' && active && (
                      <button className="icon-button" title={task.state === 'pending' ? '标记执行中' : '标记完成'}
                        aria-label={task.state === 'pending' ? '标记执行中' : '标记完成'} onClick={() => void run(async () => {
                          await onTransferUpdated(await api.updateSyncTask(task.id, { state: task.state === 'pending' ? 'running' : 'completed' }));
                        }, '任务状态已更新')}>{task.state === 'pending' ? <Play size={15} /> : <Check size={15} />}</button>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <WorkspaceState
          icon={Activity}
          kind={tasks ? 'empty' : stale ? 'error' : 'loading'}
          title={!tasks ? (stale ? '无法读取后台任务' : '正在读取后台任务…') : tasks.length ? '当前筛选没有任务' : '还没有后台任务'}
        />
      )}
    </div>
  );
}

function DuplicateWorkspace({
  result: latestResult,
  nodeId,
  mediaType,
  onMediaTypeChange,
  onCached,
  onNodeChange,
  onPage,
  onCleaned,
  working,
}: {
  result: DuplicateCheckResult | null;
  nodeId: string;
  mediaType: CatalogMediaType | null;
  onMediaTypeChange: (type: CatalogMediaType | null) => void;
  onCached: (page: DuplicateCheckResult | null) => void;
  onNodeChange: (id: string) => void;
  onPage: (snapshot: string, offset: number) => void;
  onCleaned: (page: DuplicateCheckResult | null, deletedCount: number) => void;
  working: boolean;
}) {
  const result = (latestResult?.nodeId ?? '') === nodeId && (latestResult?.mediaType ?? null) === mediaType ? latestResult : null;
  const check = useCleanupCheck('duplicates', nodeId, 1);
  const checking = check.checking;
  const list = useRef<HTMLDivElement>(null);
  const [nodes, setNodes] = useState<DuplicateNode[] | null>(null);
  const [nodesError, setNodesError] = useState(false);
  const [nodesRetry, setNodesRetry] = useState(0);
  const [cacheState, setCacheState] = useState<'loading' | 'read' | 'error'>('loading');
  const [cacheRetry, setCacheRetry] = useState(0);
  const [cleanup, setCleanup] = useState<{ group: DuplicateGroup; snapshot: DuplicateCheckResult } | null>(null);
  const [single, setSingle] = useState<{ file: DuplicateGroup['files'][number]; groupId: string; snapshot: DuplicateCheckResult } | null>(null);
  const openCleanup = useCallback((group: DuplicateGroup) => {
    if (result) setCleanup({ group, snapshot: result });
  }, [result]);
  const openSingle = useCallback((file: DuplicateGroup['files'][number], groupId: string) => {
    if (result) setSingle({ file, groupId, snapshot: result });
  }, [result]);
  useEffect(() => {
    if (list.current) list.current.closest('.workspace')?.scrollTo({ top: 0 });
  }, [result?.offset]);
  useEffect(() => {
    const controller = new AbortController();
    setNodesError(false);
    void api.duplicateNodes(controller.signal).then(({ nodes: choices }) => {
      if (!controller.signal.aborted) setNodes(choices);
    }).catch(() => {
      if (!controller.signal.aborted) setNodesError(true);
    });
    return () => controller.abort();
  }, [nodesRetry]);
  useEffect(() => {
    const controller = new AbortController();
    setCacheState('loading');
    void api.cachedDuplicates(nodeId, mediaType, controller.signal).then((page) => {
      if (controller.signal.aborted) return;
      onCached(page);
      setCacheState('read');
    }).catch(() => {
      if (!controller.signal.aborted) setCacheState('error');
    });
    return () => controller.abort();
  }, [nodeId, mediaType, onCached, cacheRetry, check.completedId]);
  const readingCache = cacheState === 'loading';
  const nodeMissing = !!nodeId && nodes !== null && !nodes.some(({ id }) => id === nodeId);
  return (
    <div className="duplicate-results">
      <div className="ui-toolbar">
        <div className="cleanup-summary">
          <strong>重复文件</strong>
          <span>按文件内容指纹（SHA-256 或 MD5）查找相同文件</span>
          {result?.checkedAt && <span>上次检查：{formatTime(result.checkedAt)}</span>}
        </div>
        <div className="cleanup-filters">
          <label className="catalog-node-filter">存储节点
            <select value={nodeId} disabled={working || checking || (!nodes?.length && !nodeId)}
              onChange={(event) => onNodeChange(event.target.value)}>
              <option value="">全部节点</option>
              {nodes?.map((node) => <option key={node.id} value={node.id}>{node.nodePath || node.name}</option>)}
              {nodeId && (!nodes || nodeMissing) && <option value={nodeId}>{nodes ? '节点已不可用' : '正在读取当前节点…'}</option>}
            </select>
          </label>
          <label className="catalog-node-filter">文件类型
            <select value={mediaType ?? ''} disabled={working}
              onChange={(event) => onMediaTypeChange((event.target.value || null) as CatalogMediaType | null)}>
              <option value="">全部文件</option>
              <option value="video">视频</option>
              <option value="image">图片</option>
              <option value="other">其他文件</option>
            </select>
          </label>
          <button type="button" className="primary-button" onClick={() => void check.start()}
            disabled={working || checking || readingCache || nodeMissing || (!!nodeId && !nodes)}>
            <RefreshCw size={16} className={checking ? 'spin' : ''} />{checking ? '正在检查…' : result ? '重新检查' : '开始检查'}
          </button>
        </div>
        {nodesError && <button type="button" className="ghost-button" onClick={() => setNodesRetry((value) => value + 1)}>重试读取节点</button>}
      </div>
      {!checking && result && <div className="ui-surface metrics-strip">
        <div><span>本次检查</span><strong>{result.checkedCount.toLocaleString('zh-CN')} 个文件</strong></div>
        <div><span>重复组</span><strong>{result.totalGroups.toLocaleString('zh-CN')}</strong></div>
        <div><span>重复文件</span><strong>{result.totalFiles.toLocaleString('zh-CN')}</strong></div>
        <div><span>可审查空间</span><strong>{formatBytes(result.reclaimable)}</strong></div>
      </div>}
      {check.error && !checking && <div className="task-error" role="alert">{check.error}</div>}
      {checking ? <CleanupCheckProgress task={check.task} title="统计可检查文件" /> : result?.groups.length ? (
        <div className="duplicate-list" ref={list}>
          <DuplicatePagination label="顶部重复组分页" offset={result.offset} total={result.totalGroups} pageSize={result.pageSize}
            pending={working || readingCache} onPage={(offset) => onPage(result.snapshotId, offset)} />
          {result.groups.map((group, index) => (
            <DuplicateGroupSection key={`${result.snapshotId}:${group.id}`} group={group}
              index={result.offset + index} snapshot={result.snapshotId} pageSize={result.groupPageSize}
              working={working || readingCache} onCleanup={openCleanup} onDelete={openSingle} />
          ))}
          <DuplicatePagination label="重复组分页" offset={result.offset} total={result.totalGroups} pageSize={result.pageSize}
            pending={working || readingCache} onPage={(offset) => onPage(result.snapshotId, offset)} />
        </div>
      ) : (
        result ? <WorkspaceState icon={Copy} title={mediaType ? '没有符合当前类型的重复组' : '没有发现重复文件'} />
          : readingCache ? <WorkspaceState kind="loading" title="读取上次检查结果" />
            : cacheState === 'error' ? <WorkspaceState kind="error" title="无法读取上次检查结果"
              action={<button type="button" className="ghost-button" onClick={() => setCacheRetry((value) => value + 1)}>重试读取</button>} />
              : <WorkspaceState icon={Copy} title="尚未检查" />
      )}
      {cleanup && (
        <DuplicateCleanupDialog
          group={cleanup.group} snapshot={cleanup.snapshot}
          onClose={() => setCleanup(null)}
          onComplete={(outcome) => onCleaned(outcome.page, outcome.deletedCount)}
        />
      )}
      {single && (
        <CleanupDeleteDialog file={single.file} location={single.file.nodeName}
          context={{ snapshotId: single.snapshot.snapshotId, groupId: single.groupId }}
          onClose={() => setSingle(null)} onDeleted={async () => {
            let page = await api.cachedDuplicates(single.snapshot.nodeId ?? '', single.snapshot.mediaType).catch((error) => {
              onCleaned(null, 1);
              setCacheState('error');
              throw error;
            });
            if (page && single.snapshot.offset > 0) {
              const offset = Math.min(single.snapshot.offset, Math.max(0, Math.ceil(page.totalGroups / page.pageSize) - 1) * page.pageSize);
              if (offset > 0) page = await api.duplicatePage(page.snapshotId, offset, page.mediaType).catch(() => page);
            }
            onCleaned(page, 1);
          }} />
      )}
    </div>
  );
}

function DuplicatePagination({ label, offset, total, pageSize, pending, onPage }: {
  label: string; offset: number; total: number; pageSize: number; pending: boolean; onPage: (offset: number) => void;
}) {
  return <WorkspacePagination label={label} page={Math.floor(offset / pageSize)} count={Math.ceil(total / pageSize)}
    pending={pending} onChange={(page) => onPage(page * pageSize)} />;
}

const DuplicateGroupSection = memo(function DuplicateGroupSection({ group, index, snapshot, pageSize, working, onCleanup, onDelete }: {
  group: DuplicateGroup; index: number; snapshot: string; pageSize: number;
  working: boolean; onCleanup: (group: DuplicateGroup) => void;
  onDelete: (file: DuplicateGroup['files'][number], groupId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(group);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const toggle = () => setExpanded((current) => !current);
  const turnPage = async (offset: number) => {
    setPending(true);
    setError('');
    try {
      setPage(offset === 0 ? group : await api.duplicateGroupPage(snapshot, group.id, offset));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取副本');
    } finally {
      setPending(false);
    }
  };
  return (
    <section className={`duplicate-group${expanded ? ' is-expanded' : ''}`}>
      <header>
        <div><span>重复组 {String(index + 1).padStart(2, '0')}</span><strong>{group.totalFiles} 个相同文件 · {formatBytes(group.size)}</strong></div>
        <div className="duplicate-group-actions">
          <code>{group.algorithm} · {group.digest.slice(0, 12)}</code>
          <button className="duplicate-layout-toggle" type="button" aria-expanded={expanded} onClick={toggle}>
            {expanded ? '收起对比' : '并排对比'}
          </button>
          {group.cleanupUnavailable === null && (
            <button className="danger-button duplicate-cleanup-button" type="button" disabled={working}
              onClick={() => onCleanup(group)}><Trash2 size={13} />仅保留基准文件</button>
          )}
        </div>
      </header>
      {group.cleanupUnavailable && <p className="duplicate-cleanup-note">{group.cleanupUnavailable}</p>}
      <div className="duplicate-files">
        {!expanded && <div className="duplicate-file-row duplicate-columns">
          <div className="duplicate-file">
            <span className="duplicate-column-file">文件 / 路径</span><span>存储节点</span><span className="duplicate-column-date">修改时间</span>
          </div>
          <div className="cleanup-row-actions">操作</div>
        </div>}
        {page.files.map((file, fileIndex) => {
          const location = file.nodePath || file.nodeName || '节点不可用';
          return (
            <div className="duplicate-file-row" key={file.id}>
            <button
              className="duplicate-file"
              type="button"
              aria-expanded={expanded}
              onClick={toggle}
            >
              <FileRowThumbnail
                key={file.indexedAt}
                kind="file"
                mediaType={file.mediaType}
                src={file.mediaType ? catalogThumbnailUrl(file.id) : null}
              />
              <span className="duplicate-file-details">
                <strong title={file.name}>{file.name}</strong>
                <span title={file.path}>{file.path}</span>
              </span>
              <span className="duplicate-file-source" title={location}>{expanded && <small>存储节点 · </small>}{location}</span>
              <time dateTime={file.modifiedAt ?? undefined}>{formatTime(file.modifiedAt)}</time>
              <span className={page.offset + fileIndex === 0 ? 'keep-label' : 'review-label'}>{page.offset + fileIndex === 0 ? '保留基准' : '待审查'}</span>
            </button>
              <div className="cleanup-row-actions">
                <CleanupRevealButton file={file} />
                <CleanupDeleteButton file={file} disabled={working || pending} onClick={() => onDelete(file, group.id)} />
              </div>
            </div>
          );
        })}
      </div>
      {error && <div className="task-error" role="alert">{error}</div>}
      <DuplicatePagination label={`重复组 ${index + 1} 副本分页`} offset={page.offset} total={group.totalFiles}
        pageSize={pageSize} pending={pending} onPage={(offset) => void turnPage(offset)} />
    </section>
  );
});

function DuplicateCleanupDialog({ group, snapshot, onClose, onComplete }: {
  group: DuplicateGroup;
  snapshot: DuplicateCheckResult;
  onClose: () => void;
  onComplete: (outcome: Awaited<ReturnType<typeof api.keepDuplicateBase>>) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(group);
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ tone: 'success' | 'warning' | 'error'; title: string; summary: string; detail?: string } | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const base = group.files[0];
  const count = group.totalFiles - 1;
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => { if (result) closeButton.current?.focus(); }, [result]);

  const selectPage = async (offset: number) => {
    setLoading(true);
    setError('');
    try {
      setPage(offset ? await api.duplicateGroupPage(snapshot.snapshotId, group.id, offset) : group);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取副本');
    } finally {
      setLoading(false);
    }
  };
  const confirm = async () => {
    setDeleting(true);
    setError('');
    try {
      const outcome = await api.keepDuplicateBase(snapshot.snapshotId, group.id, base.id, count, snapshot.offset, snapshot.mediaType);
      const { stopped, deletedCount, remainingCount } = outcome;
      if (!stopped) {
        setResult({ tone: 'success', title: '清理成功', summary: `已删除 ${deletedCount} 个副本，基准文件已保留。` });
      } else {
        const location = stopped.nodeName ? `${stopped.nodeName} / ${stopped.path}` : stopped.path;
        setResult({
          tone: deletedCount ? 'warning' : 'error',
          title: !remainingCount ? '副本已删除，清单未更新' : deletedCount ? '清理部分完成' : '清理未完成',
          summary: `已删除 ${deletedCount} 个副本，${remainingCount} 个未删除。`,
          detail: `${location}：${stopped.message}`,
        });
      }
      onComplete(outcome);
    } catch (cause) {
      const rejected = cause instanceof ApiRequestError && [400, 409, 415].includes(cause.status);
      setResult({
        tone: 'error',
        title: rejected ? '未执行清理' : '无法确认清理结果',
        summary: rejected ? `未删除副本，本次计划清理 ${count} 个。` : '请重新检查重复文件，确认剩余副本后再操作。',
        detail: cause instanceof Error ? cause.message : undefined,
      });
    } finally {
      setDeleting(false);
    }
  };
  const location = (file: DuplicateGroup['files'][number]) => file.nodeName ? `${file.nodeName} / ${file.path}` : file.path;
  return (
    <dialog className="dialog duplicate-cleanup-dialog" ref={dialog} aria-labelledby="duplicate-cleanup-title"
      onCancel={(event) => { event.preventDefault(); if (!deleting) onClose(); }}>
      <header className="dialog-head"><h2 id="duplicate-cleanup-title">仅保留基准文件</h2></header>
      <div className="dialog-form">
        <div className="duplicate-cleanup-base"><strong>{result ? '基准文件' : '保留'}</strong><span>{location(base)}</span></div>
        {result ? (
          <>
            <div className="duplicate-cleanup-result" data-tone={result.tone} role={result.tone === 'success' ? 'status' : 'alert'}>
              <strong>{result.title}</strong>
              <p>{result.summary}</p>
              {result.detail && <p>{result.detail}</p>}
            </div>
            <footer className="dialog-actions">
              <button className="primary-button" ref={closeButton} type="button" onClick={onClose}>关闭</button>
            </footer>
          </>
        ) : (
          <>
            <p>将永久删除以下 {count} 个副本（含所有分页），无法在这里恢复。</p>
            <ul className="duplicate-cleanup-files">
              {page.files.slice(page.offset === 0 ? 1 : 0).map((file) => <li key={file.id}>{location(file)}</li>)}
            </ul>
            <DuplicatePagination label="待删除副本分页" offset={page.offset} total={group.totalFiles}
              pageSize={snapshot.groupPageSize} pending={loading || deleting} onPage={(offset) => void selectPage(offset)} />
            {deleting && <p role="status">正在校验并删除副本…</p>}
            {error && <p className="task-error" role="alert">{error}</p>}
            <footer className="dialog-actions">
              <button className="ghost-button" type="button" autoFocus disabled={deleting} onClick={onClose}>取消</button>
              <button className="danger-button" type="button" disabled={loading || deleting || !!error}
                onClick={() => void confirm()}><Trash2 size={15} />{deleting ? '正在清理…' : `删除 ${count} 个副本`}</button>
            </footer>
          </>
        )}
      </div>
    </dialog>
  );
}

function NewNodeDialog({
  open,
  working,
  volume,
  onClose,
  onOpenAuthorization,
  onCreated,
}: {
  open: boolean;
  working: boolean;
  volume: MountedVolume | null;
  onClose: () => void;
  onOpenAuthorization: () => void;
  onCreated: (
    node: Pick<GraphNode, 'type'>,
    config: Record<string, string>,
  ) => Promise<void>;
}) {
  const [type, setType] = useState<NodeType>('folder');
  const [root, setRoot] = useState('');
  const [folderName, setFolderName] = useState('');
  const [connections, setConnections] = useState<BaiduConnection[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [loadingConnections, setLoadingConnections] = useState(false);
  const [authError, setAuthError] = useState('');
  const [selectingFolder, setSelectingFolder] = useState(false);
  const [folderError, setFolderError] = useState('');
  const [photosStatus, setPhotosStatus] = useState<NodeStatus | null>(null);
  const [checkingPhotos, setCheckingPhotos] = useState(false);
  const [photosError, setPhotosError] = useState('');
  const photosRequest = useRef(0);

  useEffect(() => {
    if (!open) return;
    setType('folder');
    setFolderName(volume?.name || ''); setRoot(volume?.path || '');
    setConnectionId(''); setConnections([]);
    setRootPath('');
    setAuthError('');
    setSelectingFolder(false); setFolderError('');
    setPhotosStatus(null); setPhotosError('');
  }, [open, volume]);

  useEffect(() => {
    if (!open || type !== 'baidu') return undefined;
    let active = true;
    setLoadingConnections(true);
    setAuthError('');
    void api.baiduConnections()
      .then(({ connections: items }) => {
        if (!active) return;
        setConnections(items.filter((item) =>
          item.state === 'authorized' && !item.requiresNewAuthorization && item.authorizedPaths.length > 0,
        ));
      })
      .catch((error) => {
        if (active) setAuthError(error instanceof Error ? error.message : '无法读取授权连接');
      })
      .finally(() => { if (active) setLoadingConnections(false); });
    return () => { active = false; };
  }, [open, type]);

  useEffect(() => {
    if (!open || type !== 'photos') return undefined;
    let active = true;
    setCheckingPhotos(true);
    setPhotosError('');
    void api.systemPhotos().then((status) => {
      if (active) setPhotosStatus(status);
    }).catch((error) => {
      if (active) setPhotosError(error instanceof Error ? error.message : '无法检查系统图库');
    }).finally(() => { if (active) setCheckingPhotos(false); });
    return () => { active = false; };
  }, [open, type]);

  const selectedConnection = connections.find((item) => item.id === connectionId) ?? connections[0];

  const chooseFolder = async () => {
    setSelectingFolder(true);
    setFolderError('');
    try {
      const result = await api.selectFolder();
      setRoot(result.path);
      setFolderName(result.name);
    } catch (error) {
      const message = error instanceof Error ? error.message : '文件夹选择失败';
      if (message !== '已取消选择文件夹') setFolderError(message);
    } finally {
      setSelectingFolder(false);
    }
  };

  const changeType = (nextType: NodeType) => {
    if (nextType === type) return;
    photosRequest.current++;
    setType(nextType);
    setRootPath('');
    setFolderError('');
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    if (type === 'photos') {
      if (photosStatus?.state !== 'ready') {
        const request = ++photosRequest.current;
        setCheckingPhotos(true);
        setPhotosError('');
        try {
          const next = await api.systemPhotos(true);
          if (request !== photosRequest.current) return;
          setPhotosStatus(next);
          if (next.state !== 'ready') return;
        } catch (error) {
          if (request === photosRequest.current) setPhotosError(error instanceof Error ? error.message : '无法授权系统图库');
          return;
        } finally {
          if (request === photosRequest.current) setCheckingPhotos(false);
        }
      }
      await onCreated({ type }, {});
      return;
    }
    const config: Record<string, string> = type === 'folder'
      ? { root }
      : { connectionId: selectedConnection.id, rootPath };
    void onCreated({ type }, config);
  };

  const canCreate = !working && (type === 'folder' ? Boolean(root) && !selectingFolder
    : type === 'photos' ? !checkingPhotos
      : !loadingConnections && !authError && selectedConnection?.authorizedPaths.includes(rootPath));
  const close = () => {
    photosRequest.current++;
    onClose();
  };

  return (
    <Dialog
      open={open}
      title="新建存储节点"
      eyebrow="节点图"
      onClose={close}
      headerAction={type === 'baidu' && (
        <button type="button" className="dialog-head-link" onClick={onOpenAuthorization}>
          <KeyRound size={14} aria-hidden="true" />管理授权
        </button>
      )}
    >
      <form className="dialog-form" onSubmit={(event) => void submit(event)}>
        <div className="type-selector">
          <button type="button" aria-pressed={type === 'folder'} className={type === 'folder' ? 'is-active' : ''} onClick={() => changeType('folder')}>
            <Folder size={19} /><span><strong>文件夹</strong><small>本地或挂载目录</small></span>
          </button>
          <button type="button" aria-pressed={type === 'photos'} className={type === 'photos' ? 'is-active' : ''} onClick={() => changeType('photos')}>
            <ProviderIcon type="photos" size={20} /><span><strong>系统图库</strong><small>macOS 照片 · 只读</small></span>
          </button>
          <button type="button" aria-pressed={type === 'baidu'} className={type === 'baidu' ? 'is-active' : ''} onClick={() => changeType('baidu')}>
            <ProviderIcon type="baidu" size={24} /><span><strong>百度网盘</strong><small>使用已授权的目录</small></span>
          </button>
        </div>
        <div className="form-grid">
          {type === 'folder' ? (
            <div className="span-2 folder-picker">
              <button type="button" className="secondary-button" onClick={() => void chooseFolder()} disabled={selectingFolder}>
                {selectingFolder ? <LoaderCircle className="spin" size={17} /> : <Folder size={17} />}
                {root ? '重新选择文件夹' : '在访达中选择文件夹'}
              </button>
              {root ? (
                <div className="folder-selection">
                  <span className="file-icon"><Folder size={17} /></span>
                  <div><strong>{folderName}</strong><code>{root}</code></div>
                </div>
              ) : (
                <span className="folder-picker-empty">选择要添加的存储目录</span>
              )}
              {folderError && <span className="field-error">{folderError}</span>}
            </div>
          ) : type === 'photos' ? (
            <div className="span-2 folder-picker">
              {checkingPhotos ? <span className="field-hint" role="status">正在检查系统图库权限…</span>
                : photosStatus?.state === 'ready' ? <span className="field-hint" role="status">系统图库已授权</span>
                  : photosStatus?.authorization === 'notDetermined' && !photosError
                    ? <span className="field-hint">创建时需在 macOS 中允许访问「照片」。</span>
                    : <span className="field-error" role="alert">{photosError || photosStatus?.error}</span>}
            </div>
          ) : (
            <>
              {loadingConnections ? (
                <span className="span-2 field-hint" role="status">正在读取百度授权…</span>
              ) : authError ? (
                <span className="span-2 field-error" role="alert">{authError}</span>
              ) : connections.length ? (
                <label className="span-2">
                  <span>百度网盘授权</span>
                  <select value={selectedConnection?.id ?? ''} onChange={(event) => {
                    setConnectionId(event.target.value);
                    setRootPath('');
                  }}>
                    {connections.map((connection) => (
                      <option key={connection.id} value={connection.id}>
                        {[connection.appName || connection.name, connection.authorizedPaths[0], connection.appKeyHint].filter(Boolean).join(' · ')}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className="span-2 field-hint">暂无可用的百度网盘授权。</span>
              )}
              {selectedConnection && !loadingConnections && !authError && (
                <label className="span-2">
                  <span>节点目录</span>
                  <select required value={rootPath} onChange={(event) => setRootPath(event.target.value)}>
                    <option value="">请选择本次授权的目录</option>
                    {selectedConnection.authorizedPaths.map((path) => (
                      <option key={path} value={path}>{path}</option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {type !== 'photos' && <span className="span-2 field-hint">名称和节点 ID 自动生成，创建后可在节点设置中修改。</span>}
        </div>
        <footer className="dialog-actions">
          <button type="button" className="ghost-button" onClick={close}>取消</button>
          <button
            type="submit"
            className="primary-button"
            disabled={!canCreate}
          >
            {type === 'photos' && photosStatus?.state !== 'ready'
              ? photosStatus?.authorization === 'notDetermined' ? '授权并创建' : '检查权限并创建'
              : '验证并创建'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

export default App;
