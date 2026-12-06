import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Database, File, FileImage, Film, LoaderCircle, Search, X } from 'lucide-react';
import { api, catalogThumbnailUrl, mediaContentUrl } from './api';
import type { CatalogFile, CatalogMediaType, CatalogPage } from './types';
import './catalog.css';

const PAGE_SIZE = 40;
const TYPES = [
  ['', '全部'], ['image', '图片'], ['video', '视频'], ['other', '其他文件'],
] as const;
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
const numberFormat = new Intl.NumberFormat('zh-CN');
const nodeStatus = { indexed: '', unindexed: ' · 未建文件清单', unavailable: ' · 文件清单不可用' };

function fileSize(size: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const scale = size > 0 ? Math.min(4, Math.floor(Math.log(size) / Math.log(1024))) : 0;
  return `${(size / 1024 ** scale).toFixed(scale ? 1 : 0)} ${units[scale]}`;
}

function FileThumbnail({ file }: { file: CatalogFile }) {
  const [failed, setFailed] = useState(false);
  const Icon = file.mediaType === 'image' ? FileImage : file.mediaType === 'video' ? Film : File;
  return (
    <span className="catalog-thumbnail" aria-hidden="true">
      <Icon size={18} strokeWidth={1.5} />
      {file.mediaType && !failed && (
        <img alt="" src={catalogThumbnailUrl(file.id)} loading="lazy" onError={() => setFailed(true)} />
      )}
    </span>
  );
}

function FileDetails({ file, nodeName, onClose }: { file: CatalogFile; nodeName: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog className="catalog-dialog" ref={dialog} aria-labelledby="catalog-file-name" onClose={onClose}>
      <header>
        <h2 id="catalog-file-name">{file.name}</h2>
        <button className="icon-button" aria-label="关闭详情" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {file.mediaType && (
        <div className="catalog-preview">
          {failed ? <span>无法预览此文件</span> : file.mediaType === 'video' ? (
            <video controls playsInline preload="metadata" aria-label={file.name}
              src={mediaContentUrl(file.id, file.timestampS)} onError={() => setFailed(true)} />
          ) : (
            <img alt={file.name} src={mediaContentUrl(file.id)} onError={() => setFailed(true)} />
          )}
        </div>
      )}
      <dl>
        <dt>存储节点</dt><dd>{nodeName}</dd>
        <dt>路径</dt><dd>{file.path}</dd>
        <dt>大小</dt><dd>{fileSize(file.size)}</dd>
        {file.timestampS != null && <><dt>匹配画面</dt><dd>{file.timestampS.toFixed(1)} 秒</dd></>}
      </dl>
    </dialog>
  );
}

export function CatalogWorkspace({ refreshVersion }: { refreshVersion: number }) {
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [mediaType, setMediaType] = useState<CatalogMediaType | ''>('');
  const [page, setPage] = useState(0);
  const [nodes, setNodes] = useState<CatalogPage['nodes']>([]);
  const [files, setFiles] = useState<CatalogFile[]>([]);
  const [total, setTotal] = useState(0);
  const [hasAnalyzedMedia, setHasAnalyzedMedia] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<CatalogFile | null>(null);
  const appliedRefresh = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const refreshing = refreshVersion > appliedRefresh.current;
    setLoading(true);
    setError('');
    const load = async () => {
      if (!query || refreshing) {
        const result = await api.catalog({ nodeId, mediaType, offset: page * PAGE_SIZE, refresh: refreshing, signal });
        if (signal.aborted) return;
        appliedRefresh.current = refreshVersion;
        setNodes(result.nodes);
        if (nodeId && !result.nodes.some((node) => node.id === nodeId)) {
          setNodeId('');
          setPage(0);
          return;
        }
        if (!query) {
          if (page && page * PAGE_SIZE >= result.total) {
            setPage(Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1));
            return;
          }
          setFiles(result.files);
          setTotal(result.total);
        }
      }
      if (query) {
        const result = await api.searchCatalog(query, nodeId, mediaType === 'other' ? null : mediaType || null, signal);
        if (signal.aborted) return;
        setFiles(result.files);
        setHasAnalyzedMedia(result.hasAnalyzedMedia);
      }
    };
    void load().catch((failure: unknown) => {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : '读取全局文件失败');
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [query, nodeId, mediaType, page, refreshVersion, retry]);

  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.trim()) return;
    if (draft.trim() === query) setRetry((value) => value + 1);
    setQuery(draft.trim());
    if (mediaType === 'other') setMediaType('');
    setPage(0);
  };
  const clearQuery = () => { setDraft(''); setQuery(''); setPage(0); };
  const indexed = nodes.filter((node) => node.status === 'indexed').length;
  const unavailable = nodes.filter((node) => node.status === 'unavailable').length;
  const nodeNames = new Map(nodes.map((node) => [node.id, node.name]));
  const pageCount = Math.ceil(total / PAGE_SIZE);

  return (
    <div className="catalog-workspace">
      <div className="catalog-controls">
        <form className="catalog-search" onSubmit={search}>
          <Search aria-hidden="true" size={21} strokeWidth={1.7} />
          <input aria-label="自然语言搜索" placeholder="例如：雪山脚下的湖泊" maxLength={120}
            value={draft} onChange={(event) => setDraft(event.target.value)} />
          {(draft || query) && (
            <button className="icon-button" type="button" aria-label="清除搜索" onClick={clearQuery}><X size={16} /></button>
          )}
          <button className="primary-button" type="submit" disabled={!draft.trim() || (loading && nodes.length === 0)}>搜索</button>
        </form>
        <p className="catalog-hint">用自然语言描述画面，按 CLIP 向量的相似度查找已分析的图片和视频。</p>
        <div className="catalog-toolbar">
          <div className="catalog-types" aria-label="文件类型" role="group">
            {TYPES.filter(([key]) => !query || key !== 'other').map(([key, label]) => (
              <button key={key} type="button" aria-pressed={mediaType === key}
                onClick={() => { setMediaType(key); setPage(0); }}>{label}</button>
            ))}
          </div>
          <label className="catalog-node-filter">
            <Database size={15} aria-hidden="true" />
            <select aria-label="存储节点" value={nodeId} onChange={(event) => { setNodeId(event.target.value); setPage(0); }}>
              <option value="">全部节点</option>
              {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}{nodeStatus[node.status]}</option>)}
            </select>
          </label>
        </div>
      </div>
      <div className="catalog-summary">
        <strong>{query ? `“${query}” · 语义搜索` : '文件清单'}</strong>
        <div role="status">
          {!loading && !error && (query ? `${files.length} 个最相关结果` : `${numberFormat.format(total)} 个文件`)}
          {nodes.length > 0 && <span>文件清单可用：{indexed}/{nodes.length} 个节点{unavailable > 0 && ` · ${unavailable} 个暂不可读取`}</span>}
        </div>
      </div>
      {loading ? (
        <div className="catalog-empty" role="status"><LoaderCircle className="spin" size={21} />{query ? '正在搜索相关画面…' : '正在读取文件清单…'}</div>
      ) : error ? (
        <div className="catalog-empty" role="alert"><strong>{error}</strong>
          <button className="secondary-button" onClick={() => setRetry((value) => value + 1)}>重试</button>
        </div>
      ) : files.length === 0 ? (
        <div className="catalog-empty">
          {query ? <Search size={24} /> : <Database size={24} />}
          <strong>{query ? (hasAnalyzedMedia ? '没有可显示的搜索结果' : '当前范围没有可搜索的 CLIP 向量') : '当前范围的文件清单为空'}</strong>
          <span>{query ? '可调整筛选范围，或前往节点的「文件清单与媒体分析」，分析图片或视频以生成 CLIP 向量。'
            : '前往节点的「文件清单与媒体分析」扫描文件，或切换节点和文件类型。'}</span>
        </div>
      ) : (
        <div className="catalog-table-wrap">
          <table className="catalog-table">
            <thead><tr><th scope="col">文件 / 路径</th><th scope="col">存储节点</th><th scope="col">修改日期</th><th scope="col">大小</th></tr></thead>
            <tbody>
              {files.map((file) => (
                <tr key={file.id}>
                  <td>
                    <button className="catalog-file" onClick={() => setSelected(file)} title={file.path}>
                      <FileThumbnail file={file} />
                      <span><strong>{file.name}</strong><small>{file.path}</small></span>
                      {file.timestampS != null && <span className="catalog-timecode">{file.timestampS.toFixed(1)}s</span>}
                    </button>
                  </td>
                  <td className="catalog-source" title={nodeNames.get(file.nodeId) || file.nodeId}>{nodeNames.get(file.nodeId) || file.nodeId}</td>
                  <td>{file.modifiedAt ? dateFormat.format(new Date(file.modifiedAt)) : '—'}</td>
                  <td>{fileSize(file.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!query && !loading && !error && pageCount > 1 && (
        <div className="catalog-pagination" aria-label="分页">
          <button className="icon-button" aria-label="上一页" disabled={!page} onClick={() => setPage(page - 1)}><ChevronLeft size={17} /></button>
          <span>{page + 1} / {pageCount}</span>
          <button className="icon-button" aria-label="下一页" disabled={page + 1 >= pageCount} onClick={() => setPage(page + 1)}><ChevronRight size={17} /></button>
        </div>
      )}
      {selected && <FileDetails key={selected.id} file={selected} nodeName={nodeNames.get(selected.nodeId) || selected.nodeId} onClose={() => setSelected(null)} />}
    </div>
  );
}
