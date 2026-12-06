import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  getBezierPath,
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
  type XYPosition,
} from '@xyflow/react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  Copy,
  Database,
  File,
  FileImage,
  Film,
  Folder,
  GitBranch,
  HardDrive,
  Layers3,
  LoaderCircle,
  Menu,
  Network,
  Play,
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
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { api, nodeThumbnailUrl } from './api';
import { CatalogWorkspace } from './CatalogWorkspace';
import { MediaTagsWorkspace } from './MediaTagsWorkspace';
import baiduNetdiskLogo from './assets/baidu-netdisk.png';
import type {
  BaiduConnection,
  DuplicateGroup,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  MediaAnalyses,
  MediaAnalysisStatus,
  NodeContent,
  NodeContentEntry,
  NodeDatabase,
  NodeRole,
  NodeStatus,
  NodeType,
  SyncTask,
} from './types';

type ViewId = 'graph' | 'sync' | 'duplicates' | 'files' | 'tags';
type Notice = { kind: 'success' | 'error'; message: string } | null;

const EMPTY_GRAPH: GraphSnapshot = {
  revision: 0,
  allowedTypes: ['folder', 'baidu'],
  allowCycles: false,
  nodes: [],
  edges: [],
};

const VIEW_META = {
  graph: { label: '节点图', icon: Network, title: '节点拓扑', detail: '管理存储入口与数据流向' },
  sync: { label: '同步任务', icon: GitBranch, title: '同步任务', detail: '查看并调度节点间传输' },
  duplicates: { label: '重复文件', icon: Copy, title: '重复文件', detail: '按内容指纹审查重复项' },
  files: { label: '全局文件', icon: Database, title: '全局文件', detail: '跨节点浏览与搜索' },
  tags: { label: '媒体标签', icon: Tags, title: '媒体标签', detail: '跨节点管理图片和视频的标签' },
} satisfies Record<ViewId, { label: string; icon: typeof Network; title: string; detail: string }>;

function viewFromLocation(): ViewId {
  const id = window.location.hash.replace(/^#\/?/, '');
  return Object.hasOwn(VIEW_META, id) ? id as ViewId : id === 'media' ? 'files' : 'graph';
}

function formatBytes(bytes: number) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

function formatTime(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

function stateLabel(state: string) {
  return ({
    ready: '就绪',
    draft: '草稿',
    cancelled: '已取消',
    pending: '待执行',
    running: '执行中',
    completed: '已完成',
    failed: '失败',
    unconfigured: '待配置',
    unauthorized: '待授权',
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
  return type === 'baidu'
    ? <img className="provider-logo" src={baiduNetdiskLogo} width={size} height={size} alt="" />
    : <Folder size={size} aria-hidden="true" />;
}

type StorageNodeData = {
  node: GraphNode;
  status?: NodeStatus;
  connections?: { incoming: number; outgoing: number };
};

type CanvasNode = Node<StorageNodeData>;
type CanvasNodeChange = NodeChange<CanvasNode>;
type NodeMotion = { position: XYPosition; dragging?: boolean };

const NODE_CARD_WIDTH = 624;
const NODE_CARD_HEIGHT = NODE_CARD_WIDTH * 3 / 4;
const NODE_CARD_GAP = 48;

function StorageNode({ data, selected }: NodeProps<CanvasNode>) {
  const { node, status, connections } = data;
  const state = node.enabled ? status?.state || 'unknown' : 'disabled';
  const path = status?.root;
  const stats = status?.indexStats;
  const indexState = stats ? '已建立文件清单' : stats === null ? '尚未建立文件清单' : '文件清单状态未读取';
  const role = { source: '仅发出', sink: '仅接收', both: '可收发' }[node.role];
  return (
    <div className={`flow-node ${selected ? 'is-selected' : ''} ${!node.enabled ? 'is-disabled' : ''}`} style={{ width: NODE_CARD_WIDTH }}>
      {node.role !== 'source' && <Handle type="target" position={Position.Left} title="接收同步" />}
      <div className="flow-node-header">
        <div className="flow-node-icon" data-provider={node.type}><ProviderIcon type={node.type} size={node.type === 'baidu' ? 54 : 32} /></div>
        <div className="flow-node-copy">
          <strong title={node.name}>{node.name}</strong>
          <span>{node.type === 'baidu' ? '百度网盘' : '本地文件夹'} · {role}</span>
        </div>
        <span className="flow-node-status" data-state={state} title={status?.error || undefined}>
          <i className={`state-dot state-${state}`} aria-hidden="true" />{stateLabel(state)}
        </span>
      </div>
      <dl className="flow-node-location">
        <div><dt>目录</dt><dd><code title={path || undefined}>{path || '未读取'}</code></dd></div>
        <div><dt>ID</dt><dd><code title={node.id}>{node.id}</code></dd></div>
      </dl>
      <dl className="flow-node-metrics">
        <div><dt>清单文件数</dt><dd>{stats ? stats.files.toLocaleString('zh-CN') : '—'}</dd></div>
        <div><dt>清单文件总大小</dt><dd>{stats ? formatBytes(stats.bytes) : '—'}</dd></div>
        <div><dt>同步连线</dt><dd className="flow-node-links"><span>入 <b>{connections?.incoming ?? 0}</b></span><span>出 <b>{connections?.outgoing ?? 0}</b></span></dd></div>
      </dl>
      <div className="flow-node-index"><Database size={17} aria-hidden="true" />{indexState}</div>
      {node.role !== 'sink' && <Handle type="source" position={Position.Right} title="发起同步" />}
    </div>
  );
}

const nodeTypes = { storage: StorageNode };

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
          aria-label={`查看同步任务：${data?.direction ?? `${points.source} → ${points.target}`}`}
          title={data?.direction}
          onClick={(event) => { event.stopPropagation(); data?.openTask(id); }}
        >
          <GitBranch size={17} aria-hidden="true" />
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

const edgeTypes = { syncTask: SyncTaskEdge };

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

function Dialog({
  open,
  title,
  eyebrow,
  children,
  onClose,
}: {
  open: boolean;
  title: string;
  eyebrow: string;
  children: React.ReactNode;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="dialog" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-head">
          <div><span>{eyebrow}</span><h2>{title}</h2></div>
          <button className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
        </header>
        {children}
      </section>
    </div>
  );
}

function EmptyState({
  icon: Icon,
  title,
  detail,
  action,
}: {
  icon: typeof Database;
  title: string;
  detail: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <Icon size={28} strokeWidth={1.5} />
      <strong>{title}</strong>
      <span>{detail}</span>
      {action}
    </div>
  );
}

function App() {
  const [view, setView] = useState<ViewId>(viewFromLocation);
  const [graph, setGraph] = useState<GraphSnapshot>(EMPTY_GRAPH);
  const [statuses, setStatuses] = useState<Record<string, NodeStatus>>({});
  const [tasks, setTasks] = useState<SyncTask[]>([]);
  const [duplicates, setDuplicates] = useState<DuplicateGroup[]>([]);
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [tagsRefresh, setTagsRefresh] = useState(0);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [online, setOnline] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [nodeDialog, setNodeDialog] = useState(false);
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
    setSelectedNodeId((current) => {
      const id = renamed && current === renamed.from ? renamed.to : current;
      return id && next.nodes.some((node) => node.id === id) ? id : null;
    });
    const settled = await Promise.allSettled(
      next.nodes.map(async (node) => [node.id, await api.nodeStatus(node.id)] as const),
    );
    const nextStatuses: Record<string, NodeStatus> = {};
    for (const result of settled) {
      if (result.status === 'fulfilled') nextStatuses[result.value[0]] = result.value[1];
    }
    setStatuses(nextStatuses);
    return next;
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([
        loadGraph(),
        api.syncTasks().then(({ tasks: rows }) => setTasks(rows)),
        api.duplicates().then(({ groups }) => setDuplicates(groups)),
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

  useEffect(() => {
    const onHashChange = () => setView(viewFromLocation());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    const nodeIds = new Set(graph.nodes.map((node) => node.id));
    const prune = <T,>(current: Record<string, T>) => {
      const staleIds = Object.keys(current).filter((nodeId) => !nodeIds.has(nodeId));
      if (!staleIds.length) return current;
      const next = { ...current };
      for (const nodeId of staleIds) delete next[nodeId];
      return next;
    };
    setNodeMotion(prune);
    setNodeMeasurements(prune);
  }, [graph.nodes]);

  const selectedNode = graph.nodes.find((node) => node.id === selectedNodeId) || null;
  const selectedEdge = graph.edges.find((edge) => edge.id === selectedEdgeId) || null;
  const selectedTask = selectedEdge ? tasks.find((task) => task.edgeId === selectedEdge.id) : undefined;

  const selectEdge = useCallback((id: string) => {
    setSelectedEdgeId(id);
    setSelectedNodeId(null);
    if (window.matchMedia('(max-width: 760px)').matches) {
      requestAnimationFrame(() => document.getElementById('graph-inspector')?.scrollIntoView({ block: 'nearest' }));
    }
  }, []);

  const updateNodeIndexStats = useCallback((database: NodeDatabase) => {
    setStatuses((current) => {
      const status = current[database.nodeId];
      if (!status) return current;
      const { files, bytes } = database.summary;
      return { ...current, [database.nodeId]: { ...status, indexStats: database.exists ? { files, bytes } : null } };
    });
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

  const layoutNodes = useMemo<CanvasNode[]>(() => {
    const roleOrder: Record<NodeRole, number> = { source: 0, both: 1, sink: 2 };
    const roleCounts = new Map<number, number>();
    const placed: XYPosition[] = [];
    const cards = [...graph.nodes]
      .sort((a, b) => roleOrder[a.role] - roleOrder[b.role] || a.id.localeCompare(b.id))
      .map((node) => {
        const column = roleOrder[node.role];
        const row = roleCounts.get(column) || 0;
        roleCounts.set(column, row + 1);
        const stored = storedNodePosition(node);
        return { node, stored, target: stored || {
          x: 70 + column * (NODE_CARD_WIDTH + NODE_CARD_GAP * 2),
          y: 72 + row * (NODE_CARD_HEIGHT + NODE_CARD_GAP * 1.5),
        } };
      })
      .sort((a, b) => Number(Boolean(b.stored)) - Number(Boolean(a.stored)) || a.target.y - b.target.y);
    return cards.map(({ node, target }) => {
      const position = { ...target };
      const verticalSpacing = NODE_CARD_HEIGHT + NODE_CARD_GAP;
      let overlap: XYPosition | undefined;
      while ((overlap = placed.find((other) => (
        Math.abs(other.x - position.x) < NODE_CARD_WIDTH + NODE_CARD_GAP
        // Compare bounds directly so fractional positions still advance past the overlap.
        && position.y < other.y + verticalSpacing
        && other.y < position.y + verticalSpacing
      )))) {
        position.y = overlap.y + verticalSpacing;
      }
      placed.push(position);
      return {
        id: node.id,
        type: 'storage',
        position,
        data: { node, status: statuses[node.id], connections: connectionsByNode.get(node.id) },
        selected: selectedNodeId === node.id,
      };
    });
  }, [graph.nodes, selectedNodeId, statuses, connectionsByNode]);

  // Without its last measurement, React Flow hides a node and drops its edge
  // handles until it measures the card again.
  const measuredNodes = useMemo(() => layoutNodes.map((node) => {
    const measured = nodeMeasurements[node.id];
    return measured ? { ...node, measured } : node;
  }), [layoutNodes, nodeMeasurements]);

  const flowNodes = useMemo(() => measuredNodes.map((node) => {
    const motion = nodeMotion[node.id];
    return motion ? { ...node, ...motion } : node;
  }), [measuredNodes, nodeMotion]);

  const flowEdges = useMemo<SyncEdge[]>(() => {
    const names = new Map(graph.nodes.map((node) => [node.id, node.name]));
    const running = new Set(tasks.filter((task) => task.state === 'running').map((task) => task.edgeId));
    return graph.edges.map((edge) => {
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
  }, [graph.edges, graph.nodes, tasks, selectedEdgeId, selectEdge]);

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
    if (!source || !target || working) return;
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
    const layout = node.metadata.layout && typeof node.metadata.layout === 'object'
      ? node.metadata.layout as Record<string, unknown>
      : {};
    const metadata = {
      ...node.metadata,
      layout: { ...layout, position },
    };
    try {
      const result = await api.updateNode(nodeId, { metadata });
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
  const hasOwnRefresh = view === 'files' || view === 'tags';
  const refreshWorkspace = () => {
    if (view === 'files') setCatalogRefresh((value) => value + 1);
    else if (view === 'tags') setTagsRefresh((value) => value + 1);
    else void refreshAll();
  };

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? 'is-open' : ''}`}>
        <div className="brand">
          <span className="brand-mark"><Layers3 size={19} /></span>
          <div><strong>Cubby</strong><span>影格 · 存储编排控制台</span></div>
        </div>
        <nav className="primary-nav" aria-label="主要导航">
          {(Object.keys(VIEW_META) as ViewId[]).map((id) => {
            const item = VIEW_META[id];
            const Icon = item.icon;
            const count = id === 'graph' ? graph.nodes.length
              : id === 'sync' ? tasks.filter((task) => task.state !== 'completed').length
                : id === 'duplicates' ? duplicates.length
                  : undefined;
            return (
              <button key={id} className={view === id ? 'is-active' : ''} onClick={() => changeView(id)}>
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
          <button className="icon-button mobile-menu" onClick={() => setSidebarOpen((value) => !value)} title="打开导航">
            <Menu size={20} />
          </button>
          <div className="page-heading">
            <span>{meta.detail}</span>
            <h1>{meta.title}</h1>
          </div>
          <div className="topbar-actions">
            <button className="icon-button" onClick={refreshWorkspace} disabled={loading && !hasOwnRefresh} title="刷新数据">
              <RefreshCw size={18} className={loading && !hasOwnRefresh ? 'spin' : ''} />
            </button>
            {view === 'graph' && (
              <button className="primary-button" onClick={() => setNodeDialog(true)}>
                <CirclePlus size={17} />新建节点
              </button>
            )}
          </div>
        </header>

        <section className={`workspace view-${view}`}>
          {view === 'files' ? (
            <CatalogWorkspace refreshVersion={catalogRefresh} />
          ) : view === 'tags' ? (
            <MediaTagsWorkspace refreshVersion={tagsRefresh} />
          ) : loading ? (
            <div className="loading-state"><LoaderCircle className="spin" size={26} /><span>正在读取工作区</span></div>
          ) : view === 'graph' ? (
            <GraphWorkspace
              graph={graph}
              nodes={flowNodes}
              edges={flowEdges}
              selectedNode={selectedNode}
              selectedEdge={selectedEdge}
              selectedTask={selectedTask}
              status={selectedNode ? statuses[selectedNode.id] : undefined}
              working={working}
              onConnect={connectNodes}
              onNodesChange={changeCanvasNodes}
              onNodeDragStop={saveNodePosition}
              onSelectNode={(id) => { setSelectedNodeId(id); setSelectedEdgeId(null); }}
              onSelectEdge={selectEdge}
              onPaneClick={() => { setSelectedNodeId(null); setSelectedEdgeId(null); }}
              onDelete={deleteSelection}
              onAdd={() => setNodeDialog(true)}
              onRefresh={loadGraph}
              onIndexLoaded={updateNodeIndexStats}
              onNodeSaved={async (id, previousId) => {
                await loadGraph({ from: previousId, to: id });
                if (id !== previousId) {
                  await Promise.all([
                    api.syncTasks().then(({ tasks: rows }) => setTasks(rows)),
                    api.duplicates().then(({ groups }) => setDuplicates(groups)),
                  ]);
                }
              }}
              run={run}
            />
          ) : view === 'sync' ? (
            <SyncWorkspace
              tasks={tasks}
              graph={graph}
              onOpenGraph={() => changeView('graph')}
              onRefresh={async () => setTasks((await api.syncTasks()).tasks)}
              run={run}
            />
          ) : (
            <DuplicateWorkspace
              groups={duplicates}
              onRefresh={() => run(async () => {
                const response = await api.refreshDuplicates();
                setDuplicates(response.groups);
              }, '重复文件检查已完成')}
              working={working}
            />
          )}
        </section>
      </main>

      <NewNodeDialog
        open={nodeDialog}
        working={working}
        onClose={() => setNodeDialog(false)}
        onCreated={async (node, config) => {
          await run(async () => {
            const result = await api.createNode(node, config);
            await loadGraph();
            setSelectedNodeId(result.node.id);
            setNodeDialog(false);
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
  nodes,
  edges,
  selectedNode,
  selectedEdge,
  selectedTask,
  status,
  working,
  onConnect,
  onNodesChange,
  onNodeDragStop,
  onSelectNode,
  onSelectEdge,
  onPaneClick,
  onDelete,
  onAdd,
  onRefresh,
  onIndexLoaded,
  onNodeSaved,
  run,
}: {
  graph: GraphSnapshot;
  nodes: CanvasNode[];
  edges: SyncEdge[];
  selectedNode: GraphNode | null;
  selectedEdge: GraphEdge | null;
  selectedTask?: SyncTask;
  status?: NodeStatus;
  working: boolean;
  onConnect: (connection: Connection) => void;
  onNodesChange: (changes: CanvasNodeChange[]) => void;
  onNodeDragStop: (nodeId: string, position: XYPosition) => Promise<void>;
  onSelectNode: (id: string) => void;
  onSelectEdge: (id: string) => void;
  onPaneClick: () => void;
  onDelete: () => void;
  onAdd: () => void;
  onRefresh: () => Promise<GraphSnapshot>;
  onIndexLoaded: (database: NodeDatabase) => void;
  onNodeSaved: (id: string, previousId: string) => Promise<void>;
  run: (operation: () => Promise<void>, success?: string) => Promise<void>;
}) {
  return (
    <div className="graph-layout">
      <div className="graph-canvas">
        <div className="graph-toolbar">
          <div className="graph-legend">
            <span>来源 <ArrowRight size={19} aria-hidden="true" /> 目标</span>
            <span className="graph-legend-caption">同步方向</span>
          </div>
          <button className="ghost-button" onClick={onAdd}><CirclePlus size={16} />添加节点</button>
        </div>
        {nodes.length ? (
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onConnect={onConnect}
            onNodesChange={onNodesChange}
            onNodeDragStop={(_, node) => void onNodeDragStop(node.id, node.position)}
            onNodeClick={(_, node) => onSelectNode(node.id)}
            onEdgeClick={(_, edge) => onSelectEdge(edge.id)}
            onPaneClick={onPaneClick}
            nodesDraggable
            fitView
            fitViewOptions={{ padding: 0.25 }}
            minZoom={0.16}
            maxZoom={1.5}
            proOptions={{ hideAttribution: true }}
          >
            <Background color="#cfd2ca" gap={24} size={1} variant={BackgroundVariant.Dots} />
            <Controls showInteractive={false} />
          </ReactFlow>
        ) : (
          <EmptyState
            icon={Network}
            title="还没有存储节点"
            detail="创建第一个文件夹或网盘节点"
            action={<button className="primary-button" onClick={onAdd}><CirclePlus size={16} />新建节点</button>}
          />
        )}
      </div>

      <InspectorResizeHandle />
      <aside id="graph-inspector" className="inspector">
        {selectedNode ? (
          <NodeInspector
            key={selectedNode.id}
            node={selectedNode}
            status={status}
            working={working}
            onRefresh={onRefresh}
            onIndexLoaded={onIndexLoaded}
            onSaved={onNodeSaved}
            onDelete={onDelete}
            run={run}
          />
        ) : selectedEdge ? (
          <SyncTaskInspector edge={selectedEdge} task={selectedTask} graph={graph} working={working} onDelete={onDelete} />
        ) : (
          <div className="inspector-placeholder">
            <Network size={24} strokeWidth={1.4} />
            <strong>选择节点或连线</strong>
            <span>属性与操作会显示在这里</span>
          </div>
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
      <div className="inspector-title"><GitBranch size={19} /><h2>同步任务详情</h2></div>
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
      ) : <p className="muted">暂未读取到此连线的同步任务，可以刷新数据后重试。</p>}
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
  status,
  working,
  onRefresh,
  onIndexLoaded,
  onSaved,
  onDelete,
  run,
}: {
  node: GraphNode;
  status?: NodeStatus;
  working: boolean;
  onRefresh: () => Promise<GraphSnapshot>;
  onIndexLoaded: (database: NodeDatabase) => void;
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
  const [panelLoading, setPanelLoading] = useState(true);
  const [panelError, setPanelError] = useState('');
  const [analyses, setAnalyses] = useState<MediaAnalyses>({ image: null, video: null });
  const [analysisApiReady, setAnalysisApiReady] = useState(false);
  const [legacyAnalysis, setLegacyAnalysis] = useState<MediaAnalysisStatus | null>(null);
  const analyzing = legacyAnalysis?.state === 'running'
    || Object.values(analyses).some((analysis) => analysis?.state === 'running');
  const pendingTypes = useMemo(() => new Set(database?.files
    .filter((file) => file.mediaType && !file.index.clipVectors)
    .map((file) => file.mediaType)), [database]);

  const loadFilePanel = useCallback(async (path?: string) => {
    setPanelLoading(true);
    setPanelError('');
    try {
      let nextDatabase: NodeDatabase | null = null;
      try {
        nextDatabase = await api.nodeDatabase(node.id);
        setDatabase(nextDatabase);
        onIndexLoaded(nextDatabase);
      } catch {
        nextDatabase = null;
      }
      try {
        setContent(await api.nodeContent(node.id, path));
      } catch (contentError) {
        if (!nextDatabase) throw contentError;
        const parentOf = (value: string) => {
          const separator = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
          if (separator < 0) return '';
          return value.slice(0, separator);
        };
        const shallowestPath = [...nextDatabase.files]
          .sort((left, right) => left.path.split(/[\\/]/).length - right.path.split(/[\\/]/).length)[0]
          ?.path;
        const rootPath = node.type === 'baidu'
          ? status?.root || (shallowestPath ? parentOf(shallowestPath) : '')
          : '';
        const currentPath = path ?? rootPath;
        setContent({
          nodeId: node.id,
          root: rootPath,
          path: currentPath,
          hasMore: false,
          entries: nextDatabase.files
            .filter((file) => parentOf(file.path) === currentPath)
            .map((file) => ({
              id: file.id,
              path: file.path,
              name: file.name,
              kind: file.kind,
              size: file.size,
              modifiedAt: file.modifiedAt,
              md5: file.md5,
              mediaType: file.mediaType,
              thumbnailUrl: null,
            })),
        });
      }
    } catch (error) {
      setPanelError(error instanceof Error ? error.message : '无法读取节点文件与媒体分析数据');
    } finally {
      setPanelLoading(false);
    }
  }, [node.id, node.type, onIndexLoaded, status?.root]);

  useEffect(() => {
    setName(node.name);
    setRole(node.role);
    setRoot(status?.root || '');
  }, [node.name, node.role, status?.root]);

  useEffect(() => { void loadFilePanel(); }, [loadFilePanel]);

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
        if (legacy?.state === 'running' || (next && Object.values(next).some((analysis) => analysis?.state === 'running'))) {
          timer = setTimeout(read, 1200);
        }
      } catch {
        if (analyzing && !cancelled) timer = setTimeout(read, 2500);
      }
    };
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [analyzing, node.id]);

  useEffect(() => {
    if (analyzing || !Object.values(analyses).some(Boolean)) return;
    let cancelled = false;
    void api.nodeDatabase(node.id).then((updated) => {
      if (!cancelled) setDatabase(updated);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [analyses, analyzing, node.id]);

  const startAnalysis = (mediaType: keyof MediaAnalyses, retry: boolean) => void run(async () => {
    const { analysis: next } = await api.startMediaAnalysis(node.id, mediaType, retry);
    setAnalyses((previous) => ({ ...previous, [mediaType]: next }));
  });

  const save = () => run(async () => {
    const { node: updated } = await api.updateNode(node.id, { id: id.trim(), name, role });
    if (node.type === 'folder' && root && root !== status?.root) {
      await api.configureNode(updated.id, { root });
    }
    await onSaved(updated.id, node.id);
    setEditing(false);
  }, '节点设置已保存');

  const parentPath = (() => {
    if (!content || content.path === content.root) return null;
    const separator = Math.max(content.path.lastIndexOf('/'), content.path.lastIndexOf('\\'));
    if (separator < 0) return content.root;
    const parent = content.path.slice(0, separator);
    return parent.length >= content.root.length ? parent : content.root;
  })();
  const databaseByPath = useMemo(
    () => new Map((database?.files || []).map((file) => [file.path, file])),
    [database],
  );
  const connectionState = node.enabled ? status?.state || 'unknown' : 'disabled';

  return (
    <div className="inspector-content">
      <div className="inspector-kicker">{node.type === 'baidu' ? '百度网盘' : '文件夹'}</div>
      <div className="inspector-title">
        <span className="provider-badge" data-provider={node.type}><ProviderIcon type={node.type} size={node.type === 'baidu' ? 32 : 19} /></span>
        <div><h2>{node.name}</h2><code>{node.id}</code></div>
        <button className="icon-button" onClick={() => setEditing((value) => !value)} title="编辑节点" aria-expanded={editing}>
          <Settings2 size={17} />
        </button>
      </div>
      <div className={`status-line state-${connectionState}`}>
        <i aria-hidden="true" />
        <span>{stateLabel(connectionState)} · {roleLabel(node.role)}</span>
        {status?.root && <code title={status.root}>{status.root}</code>}
      </div>

      {editing && (
        <div className="inspector-settings">
        <form className="form-stack compact-form" onSubmit={(event) => {
          event.preventDefault();
          if (!working) void save();
        }}>
          <label><span>名称</span><input value={name} onChange={(event) => setName(event.target.value)} /></label>
          <label><span>节点 ID</span><input required maxLength={128} value={id}
            autoComplete="off" spellCheck={false} onChange={(event) => setId(event.target.value)} /></label>
          <label><span>角色</span>
            <select value={role} onChange={(event) => setRole(event.target.value as NodeRole)}>
              <option value="source">输入</option>
              <option value="both">双向</option>
              <option value="sink">输出</option>
            </select>
          </label>
          {node.type === 'folder' && (
            <label><span>根目录</span><input value={root} onChange={(event) => setRoot(event.target.value)} /></label>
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
          <button className="danger-button full-width" onClick={onDelete}><Trash2 size={16} />删除节点</button>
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
            <code title={content?.path || content?.root}>{content?.path || content?.root || '根目录'}</code>
            <button className="icon-button" title="刷新目录、文件清单与媒体分析结果" disabled={panelLoading} onClick={() => void loadFilePanel(content?.path)}>
              <RefreshCw size={15} className={panelLoading ? 'spin' : ''} />
            </button>
          </div>
          {database && (
            <div className="unified-index-bar">
              <div className="index-counts">
                <span><strong>{database.summary.files}</strong> 清单文件</span>
                <span><strong>{database.summary.fingerprintedFiles}</strong> 有 MD5 的文件</span>
                <span><strong>{database.summary.embeddingVectors}</strong> CLIP 向量</span>
                <span><strong>{database.summary.tags}</strong> 媒体标签</span>
              </div>
              <div className="index-copy">
                <p id="file-inventory-hint">扫描生成文件清单，并记录可用的 MD5 指纹用于查重。</p>
                <p id="media-analysis-hint">分析图片或视频会生成用于搜索画面的 CLIP 向量，以及描述画面的媒体标签。</p>
              </div>
              <div className="index-actions">
                <button
                  className="secondary-button"
                  aria-describedby="file-inventory-hint"
                  disabled={working || analyzing || status?.state !== 'ready'}
                  onClick={() => void run(async () => {
                    const updated = await api.updateNodeDatabase(node.id);
                    setDatabase(updated);
                    onIndexLoaded(updated);
                  }, database.exists ? '文件清单已更新' : '文件清单已创建')}
                >
                  <Database size={14} />{database.exists ? '重新扫描（清单与 MD5）' : '扫描文件（清单与 MD5）'}
                </button>
                {(['image', 'video'] as const).map((mediaType) => (
                <button key={mediaType}
                  className="secondary-button"
                  aria-describedby="media-analysis-hint"
                  disabled={working || analyzing || !analysisApiReady || !database.exists || status?.state !== 'ready'
                    || !pendingTypes.has(mediaType)}
                  onClick={() => startAnalysis(mediaType, false)}
                >
                  {mediaType === 'image' ? <FileImage size={14} /> : <Film size={14} />}
                  {mediaType === 'image' ? '分析图片（CLIP 向量与标签）' : '分析视频（CLIP 向量与标签）'}
                </button>
                ))}
              </div>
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
                      downloading: mediaType === 'image' ? '正在下载图片预览' : '正在下载视频',
                      analyzing: `正在分析${label}`,
                      publishing: '正在保存媒体分析结果',
                    }[analysis.phase || 'analyzing']) : `${label}分析${analysis.state === 'interrupted' ? '已中断' : '结束'}`}</strong>
                    <span>{analysis.succeeded} 成功 · {analysis.failures.length} 失败 / {analysis.total} 项</span>
                  </div>
                  {active && <progress aria-label={`${label}分析进度`} max={Math.max(1, analysis.total)} value={analysis.succeeded + analysis.failures.length} />}
                  {analysis.current && <small title={analysis.current}>{analysis.current.split(/[\\/]/).pop()}</small>}
                  {analysis.error && <small>{analysis.error}</small>}
                  {analysis.failures.length > 0 && (
                    <details>
                      <summary>查看失败文件（{analysis.failures.length}）</summary>
                      <ul>{analysis.failures.map((file) => <li key={file.id} title={file.path}>{file.path.split(/[\\/]/).pop()}：{file.message}</li>)}</ul>
                    </details>
                  )}
                  {!active && analysis.failures.length > 0 && <button className="secondary-button" disabled={working || analyzing || status?.state !== 'ready'} onClick={() => startAnalysis(mediaType, true)}>重试失败{label}</button>}
                </div>
                );
              })}
              {database.cloudSync && !analyzing && (
                <div className="index-analysis index-cloud">
                  <span>{database.cloudSync === 'error' ? '节点数据已保存在本机，网盘回传失败。' : '节点数据已保存在本机，等待回传网盘。'} 回传包含文件清单、MD5 指纹和已有的媒体分析结果。</span>
                  <button className="secondary-button" disabled={working || status?.state !== 'ready'} onClick={() => void run(async () => {
                    setDatabase(await api.publishNodeIndex(node.id));
                  })}>回传节点数据</button>
                </div>
              )}
            </div>
          )}
          {panelError ? (
            <div className="panel-message is-error"><AlertCircle size={17} /><span>{panelError}</span></div>
          ) : panelLoading && !content ? (
            <div className="panel-message"><LoaderCircle className="spin" size={17} /><span>正在读取目录</span></div>
          ) : content?.entries.length ? (
            <div className="unified-file-list">
              <div className="unified-file-head">
                <span />
                <span>名称</span>
                <span>MD5 指纹</span>
                <span>CLIP 向量数</span>
                <span>媒体标签</span>
                <span />
              </div>
              {content.entries.map((entry) => {
                const record = databaseByPath.get(entry.path);
                return (
                  <button
                    key={entry.path}
                    className="unified-file-row"
                    disabled={entry.kind !== 'directory'}
                    onClick={() => entry.kind === 'directory' && void loadFilePanel(entry.path)}
                    title={entry.path}
                  >
                    <FileRowThumbnail
                      key={`${node.id}:${entry.modifiedAt}:${entry.size}:${entry.thumbnailUrl}`}
                      entry={entry}
                      node={node}
                    />
                    <span className="unified-file-name">
                      <strong>{entry.name}</strong>
                      <small>{entry.kind === 'directory' ? '文件夹' : `${formatBytes(entry.size)} · ${formatTime(entry.modifiedAt)}`}</small>
                    </span>
                    <code title={record?.md5 || ''}>{record?.md5 ? record.md5.slice(0, 8) : '—'}</code>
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
          ) : (
            <div className="panel-message"><Folder size={18} /><span>此目录为空</span></div>
          )}
        </section>
    </div>
  );
}

function FileRowThumbnail({ entry, node }: { entry: NodeContentEntry; node: GraphNode }) {
  const [status, setStatus] = useState<'pending' | 'loaded' | 'failed'>('pending');
  const src = entry.mediaType && (entry.thumbnailUrl || node.type === 'folder')
    ? nodeThumbnailUrl(node.id, entry.path, entry.thumbnailUrl)
    : null;
  const Icon = entry.kind === 'directory' ? Folder
    : entry.mediaType === 'video' ? Film
    : entry.mediaType === 'image' ? FileImage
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
      {entry.mediaType === 'video' && status === 'loaded' && (
        <span className="file-row-play"><Play size={9} fill="currentColor" /></span>
      )}
    </span>
  );
}

function SyncWorkspace({
  tasks,
  graph,
  onOpenGraph,
  onRefresh,
  run,
}: {
  tasks: SyncTask[];
  graph: GraphSnapshot;
  onOpenGraph: () => void;
  onRefresh: () => Promise<void>;
  run: (operation: () => Promise<void>, success?: string) => Promise<void>;
}) {
  const [filter, setFilter] = useState('all');
  const visible = filter === 'all' ? tasks : tasks.filter((task) => task.state === filter);
  const nodeName = (id: string) => graph.nodes.find((node) => node.id === id)?.name || id;
  return (
    <div className="table-workspace">
      <div className="section-toolbar">
        <div className="segmented">
          {[
            ['all', '全部'],
            ['draft', '草稿'],
            ['pending', '待执行'],
            ['running', '执行中'],
            ['completed', '已完成'],
            ['failed', '失败'],
            ['cancelled', '已取消'],
          ].map(([id, label]) => (
            <button key={id} className={filter === id ? 'is-active' : ''} onClick={() => setFilter(id)}>{label}</button>
          ))}
        </div>
        <div className="toolbar-summary">{visible.length} 个任务</div>
      </div>
      {visible.length ? (
        <div className="data-table-wrap">
          <table className="data-table">
            <thead><tr><th>任务</th><th>数据流向</th><th>路径</th><th>状态</th><th>更新时间</th><th /></tr></thead>
            <tbody>
              {visible.map((task) => (
                <tr key={task.id}>
                  <td><code>{task.id.slice(0, 8)}</code></td>
                  <td>
                    <div className="flow-label">
                      <span>{nodeName(task.sourceNodeId)}</span><ArrowRight size={14} /><span>{nodeName(task.targetNodeId)}</span>
                    </div>
                  </td>
                  <td><span className="path-cell">{task.sourcePath || (task.state === 'draft' ? '未指定' : '全部文件')}</span></td>
                  <td><span className={`status-chip state-${task.state}`}><i />{stateLabel(task.state)}</span></td>
                  <td>{formatTime(task.updatedAt)}</td>
                  <td className="row-actions">
                    {task.state === 'pending' && (
                      <button className="icon-button" title="标记执行中" onClick={() => void run(async () => {
                        await api.updateSyncTask(task.id, { state: 'running' });
                        await onRefresh();
                      }, '任务状态已更新')}><Play size={15} /></button>
                    )}
                    {task.state === 'running' && (
                      <button className="icon-button" title="标记完成" onClick={() => void run(async () => {
                        await api.updateSyncTask(task.id, { state: 'completed' });
                        await onRefresh();
                      }, '任务已完成')}><Check size={15} /></button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState
          icon={GitBranch}
          title={tasks.length ? '当前筛选没有任务' : '还没有同步任务'}
          detail={tasks.length ? '切换筛选查看其他任务' : '在节点图中连接两个节点即可新建同步任务'}
          action={!tasks.length ? <button className="primary-button" onClick={onOpenGraph}><Network size={16} />前往节点图</button> : undefined}
        />
      )}
    </div>
  );
}

function DuplicateWorkspace({
  groups,
  onRefresh,
  working,
}: {
  groups: DuplicateGroup[];
  onRefresh: () => void;
  working: boolean;
}) {
  const totalFiles = groups.reduce((sum, group) => sum + group.files.length, 0);
  const reclaimable = groups.reduce((sum, group) => sum + Math.max(0, group.files.length - 1) * group.size, 0);
  return (
    <div className="duplicates-workspace">
      <div className="metrics-strip">
        <div><span>重复组</span><strong>{groups.length}</strong></div>
        <div><span>重复文件</span><strong>{totalFiles}</strong></div>
        <div><span>可审查空间</span><strong>{formatBytes(reclaimable)}</strong></div>
        <button className="secondary-button" onClick={onRefresh} disabled={working}>
          <RefreshCw size={16} className={working ? 'spin' : ''} />重新检查
        </button>
      </div>
      {groups.length ? (
        <div className="duplicate-list">
          {groups.map((group, index) => (
            <section className="duplicate-group" key={group.id}>
              <header>
                <div><span>重复组 {String(index + 1).padStart(2, '0')}</span><strong>{group.files.length} 个相同文件 · {formatBytes(group.size)}</strong></div>
                <code>{group.algorithm} · {group.digest.slice(0, 12)}</code>
              </header>
              <div className="duplicate-files">
                {group.files.map((file, fileIndex) => (
                  <div className="duplicate-file" key={file.id}>
                    <span className="file-icon">{file.mediaType === 'video' ? <Film size={17} /> : file.mediaType === 'image' ? <FileImage size={17} /> : <HardDrive size={17} />}</span>
                    <div><strong>{file.name}</strong><span>{file.nodeId} / {file.path}</span></div>
                    <time>{formatTime(file.modifiedAt)}</time>
                    <span className={fileIndex === 0 ? 'keep-label' : 'review-label'}>{fileIndex === 0 ? '保留基准' : '待审查'}</span>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <EmptyState icon={Copy} title="没有发现重复文件" detail="按文件内容指纹（SHA-256 或 MD5）查找相同文件" action={<button className="secondary-button" onClick={onRefresh}><RefreshCw size={16} />立即检查</button>} />
      )}
    </div>
  );
}

function NewNodeDialog({
  open,
  working,
  onClose,
  onCreated,
}: {
  open: boolean;
  working: boolean;
  onClose: () => void;
  onCreated: (
    node: Pick<GraphNode, 'type'>,
    config: Record<string, string>,
  ) => Promise<void>;
}) {
  const [type, setType] = useState<NodeType>('folder');
  const [root, setRoot] = useState('');
  const [folderName, setFolderName] = useState('');
  const [connections, setConnections] = useState<BaiduConnection[]>([]);
  const [baiduAuthConfig, setBaiduAuthConfig] = useState<{
    configured: boolean;
    callbackOrigin: string | null;
    error: string | null;
  } | null>(null);
  const [connectionId, setConnectionId] = useState('');
  const [showCustomKeys, setShowCustomKeys] = useState(false);
  const [appKey, setAppKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [authorizationLink, setAuthorizationLink] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [authorizing, setAuthorizing] = useState(false);
  const [authStarted, setAuthStarted] = useState(false);
  const [authError, setAuthError] = useState('');
  const [selectingFolder, setSelectingFolder] = useState(false);
  const [folderError, setFolderError] = useState('');

  useEffect(() => {
    setShowCustomKeys(false);
    setAppKey(''); setSecretKey('');
    setAuthorizationLink('');
    if (!open) return;
    setFolderName(''); setRoot('');
    setConnectionId(''); setConnections([]);
    setBaiduAuthConfig(null);
    setRootPath('');
    setAuthStarted(false); setAuthError('');
    setSelectingFolder(false); setFolderError('');
  }, [open]);

  useEffect(() => {
    if (!open || type !== 'baidu') return undefined;
    let active = true;
    void Promise.all([api.baiduConnections(), api.baiduAuthorizationStatus()])
      .then(([{ connections: items }, config]) => {
        if (active) {
          setConnections(items);
          setBaiduAuthConfig(config);
        }
      })
      .catch((error) => {
        if (active) setAuthError(error instanceof Error ? error.message : '无法读取授权连接');
      });
    return () => { active = false; };
  }, [open, type]);

  useEffect(() => {
    if (!open || !authStarted || !connectionId) return undefined;
    const timer = window.setInterval(() => {
      void api.baiduConnection(connectionId).then((connection) => {
        setConnections((current) => [
          connection,
          ...current.filter((item) => item.id !== connection.id),
        ]);
        if (connection.state === 'authorized') {
          setAuthStarted(false);
          setAuthError('');
          setAuthorizationLink('');
        } else if (connection.state === 'error') {
          setAuthStarted(false);
          setAuthError(connection.authError || '百度授权未完成');
          setAuthorizationLink('');
        }
      }).catch((error) => {
        setAuthStarted(false);
        setAuthError(error instanceof Error ? error.message : '授权状态读取失败');
      });
    }, 1200);
    return () => window.clearInterval(timer);
  }, [authStarted, connectionId, open]);

  const selectedConnection = connections.find((item) => item.id === connectionId);
  const canAuthorize = Boolean(baiduAuthConfig?.callbackOrigin
    && (showCustomKeys ? appKey.trim() && secretKey.trim() : baiduAuthConfig.configured)
    && !authorizing);

  const changeCredentialMode = (custom: boolean) => {
    setShowCustomKeys(custom);
    setAppKey(''); setSecretKey('');
    setAuthError('');
  };

  const openAuthorizationTab = () => {
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    return tab;
  };

  const showAuthorization = (url: string, tab: Window | null) => {
    if (tab && !tab.closed) tab.location.replace(url);
    else setAuthorizationLink(url);
    setAuthStarted(true);
  };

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

  const beginAuthorization = async () => {
    if (!canAuthorize) return;
    const tab = openAuthorizationTab();
    setAuthorizing(true);
    setAuthError('');
    try {
      const result = await api.createBaiduConnection(showCustomKeys ? {
        appKey: appKey.trim(),
        secretKey: secretKey.trim(),
      } : {});
      setConnections((current) => [
        result.connection,
        ...current.filter((item) => item.id !== result.connection.id),
      ]);
      setConnectionId(result.connection.id);
      setRootPath('');
      changeCredentialMode(false);
      showAuthorization(result.authorization.url, tab);
    } catch (error) {
      tab?.close();
      setAuthError(error instanceof Error ? error.message : '无法生成授权地址');
    } finally {
      setAuthorizing(false);
    }
  };

  const restartAuthorization = async () => {
    if (!connectionId || !baiduAuthConfig?.callbackOrigin) return;
    const tab = openAuthorizationTab();
    setAuthorizing(true);
    setAuthError('');
    setAuthorizationLink('');
    setRootPath('');
    try {
      const result = await api.restartBaiduAuthorization(connectionId);
      setConnections((current) => [
        result.connection,
        ...current.filter((item) => item.id !== result.connection.id),
      ]);
      showAuthorization(result.authorization.url, tab);
    } catch (error) {
      tab?.close();
      setAuthError(error instanceof Error ? error.message : '无法重新发起授权');
    } finally {
      setAuthorizing(false);
    }
  };

  const changeType = (nextType: NodeType) => {
    setType(nextType);
    setFolderName('');
    setRoot('');
    setConnectionId('');
    changeCredentialMode(false);
    setAuthorizationLink('');
    setRootPath('');
    setAuthStarted(false);
    setAuthError('');
    setFolderError('');
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    const config: Record<string, string> = type === 'folder'
      ? { root }
      : { connectionId, rootPath };
    void onCreated({ type }, config);
  };

  const canCreate = !working && (type === 'folder' ? Boolean(root) && !selectingFolder
    : selectedConnection?.state === 'authorized' && selectedConnection.authorizedPaths.includes(rootPath));

  return (
    <Dialog open={open} title="新建存储节点" eyebrow="节点图" onClose={onClose}>
      <form className="dialog-form" onSubmit={submit}>
        <div className="type-selector">
          <button type="button" className={type === 'folder' ? 'is-active' : ''} onClick={() => changeType('folder')}>
            <Folder size={19} /><span><strong>文件夹</strong><small>本地或挂载目录</small></span>
          </button>
          <button type="button" className={type === 'baidu' ? 'is-active' : ''} onClick={() => changeType('baidu')}>
            <ProviderIcon type="baidu" size={24} /><span><strong>百度网盘</strong><small>目录级授权</small></span>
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
          ) : (
            <>
              {connections.length > 0 && (
                <label className="span-2">
                  <span>百度网盘授权</span>
                  <select value={connectionId} disabled={authorizing} onChange={(event) => {
                    setConnectionId(event.target.value);
                    changeCredentialMode(false);
                    setAuthorizationLink('');
                    setRootPath('');
                    setAuthStarted(false);
                  }}>
                    <option value="">新授权</option>
                    {connections.map((connection) => (
                      <option key={connection.id} value={connection.id}>
                        {[connection.name, connection.authorizedPaths[0] || connection.appKeyHint,
                          stateLabel(connection.state)].filter(Boolean).join(' · ')}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!connectionId ? (
                <>
                  {showCustomKeys && (
                    <>
                      <label>
                        <span>AppKey</span>
                        <input autoComplete="off" spellCheck={false} value={appKey}
                          disabled={authorizing} onChange={(event) => setAppKey(event.target.value)} />
                      </label>
                      <label>
                        <span>SecretKey</span>
                        <input type="password" autoComplete="new-password" value={secretKey}
                          disabled={authorizing} onChange={(event) => setSecretKey(event.target.value)} />
                      </label>
                    </>
                  )}
                  <div className="span-2 oauth-step">
                    {baiduAuthConfig?.configured || showCustomKeys ? (
                      <button type="button" className="secondary-button"
                        onClick={() => void beginAuthorization()} disabled={!canAuthorize}>
                        {authorizing ? <LoaderCircle className="spin" size={16} /> : <ProviderIcon type="baidu" size={16} />}
                        打开百度授权页
                      </button>
                    ) : baiduAuthConfig ? (
                      <button type="button" className="secondary-button" onClick={() => changeCredentialMode(true)}>
                        <ProviderIcon type="baidu" size={16} />填写应用凭据
                      </button>
                    ) : !authError && (
                      <span role="status" className="field-hint">正在检查授权配置…</span>
                    )}
                    {baiduAuthConfig?.configured && (
                      <button type="button" className="ghost-button" disabled={authorizing}
                        onClick={() => changeCredentialMode(!showCustomKeys)}>
                        {showCustomKeys ? '使用默认应用' : '使用自己的应用'}
                      </button>
                    )}
                    {(authError || baiduAuthConfig?.error) && (
                      <span className="field-error">{authError || baiduAuthConfig?.error}</span>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="span-2 oauth-step">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void restartAuthorization()}
                      disabled={authorizing || authStarted || !baiduAuthConfig?.callbackOrigin || selectedConnection?.requiresNewAuthorization}
                    >
                      {authorizing || authStarted ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
                      {authStarted ? '等待授权回调'
                        : selectedConnection?.state === 'authorized' ? '重新选择授权目录' : '重新授权'}
                    </button>
                    {authorizationLink && (
                      <a href={authorizationLink} target="_blank" rel="noopener noreferrer">点击打开百度授权页</a>
                    )}
                    {(authError || selectedConnection?.authError || baiduAuthConfig?.error) && (
                      <span className="field-error">{authError || selectedConnection?.authError || baiduAuthConfig?.error}</span>
                    )}
                  </div>
                  {selectedConnection?.state === 'authorized' && (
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
            </>
          )}
          <span className="span-2 field-hint">名称和节点 ID 自动生成，创建后可在节点设置中修改。</span>
        </div>
        <footer className="dialog-actions">
          <button type="button" className="ghost-button" onClick={onClose}>取消</button>
          <button
            type="submit"
            className="primary-button"
            disabled={!canCreate}
          >
            验证并创建
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

export default App;
