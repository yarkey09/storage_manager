import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Database, File, FileImage, Film, LoaderCircle, Search, X } from 'lucide-react';
import { api, catalogThumbnailUrl, mediaContentUrl } from './api';
import type { CatalogFile, CatalogMatch, CatalogMediaType, CatalogPage, CatalogSearchResult } from './types';
import { WorkspacePagination, WorkspaceState } from './workspace-ui';
import './catalog.css';

const PAGE_SIZE = 40;
const TYPES = [
  ['', '全部'], ['image', '图片'], ['video', '视频'], ['other', '其他文件'],
] as const;
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
const numberFormat = new Intl.NumberFormat('zh-CN');
const nodeStatus = { indexed: '', unindexed: ' · 未建文件清单', unavailable: ' · 文件清单不可用' };
const matchLabels = { filename: '文件名匹配', path: '路径匹配', tag: '标签匹配', visual: '画面相似' };
const matchOptions = [
  [null, '全部'], ['filename', matchLabels.filename], ['path', matchLabels.path],
  ['tag', matchLabels.tag], ['visual', matchLabels.visual],
] as const;

function CatalogFilterGroup<T extends string | null>({ label, options, value, onChange }: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (option: T) => void;
}) {
  return (
    <div className="catalog-filter-group" role="group" aria-label={label}>
      <span className="catalog-filter-label" aria-hidden="true">{label}</span>
      <div className="ui-options">
        {options.map(([key, text]) => (
          <button key={key ?? 'all'} type="button" aria-pressed={value === key}
            onClick={() => onChange(key)}>{text}</button>
        ))}
      </div>
    </div>
  );
}

export function fileSize(size: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const scale = size > 0 ? Math.min(4, Math.floor(Math.log(size) / Math.log(1024))) : 0;
  return `${(size / 1024 ** scale).toFixed(scale ? 1 : 0)} ${units[scale]}`;
}

export function FileThumbnail({ file }: { file: CatalogFile }) {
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

export function FileDetails({ file, nodeName, onClose }: { file: CatalogFile; nodeName: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [videoFrameShown, setVideoFrameShown] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [cloudImage, setCloudImage] = useState<{ url: string; src: string; quality: string | null } | null>(null);
  const originalRequest = useRef<AbortController | null>(null);
  const originalObjectUrl = useRef<string | null>(null);
  const [originalSrc, setOriginalSrc] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [loadingOriginal, setLoadingOriginal] = useState(false);
  const [needsICloud, setNeedsICloud] = useState(false);
  const [originalError, setOriginalError] = useState('');
  const photos = file.sourceType === 'photos';
  const baidu = file.sourceType === 'baidu';
  const baiduImage = baidu && file.mediaType === 'image';
  const previewUrl = mediaContentUrl(file.id, file.mediaType === 'video' ? file.timestampS : undefined, attempt || downloaded);
  const currentCloudImage = cloudImage?.url === previewUrl ? cloudImage : null;
  const imageSrc = baiduImage ? currentCloudImage?.src : previewUrl;
  const imageQuality = baiduImage ? currentCloudImage?.quality : photos ? 'reduced' : 'original';
  const qualityLabel = failed ? null : file.mediaType === 'video' && videoFrameShown ? '原视频'
    : file.mediaType === 'image' && loaded
      ? showOriginal || imageQuality === 'original' ? '原图' : imageQuality === 'reduced' ? '低清图' : null
      : null;
  const viewOriginal = async (allowICloud = false) => {
    if (originalRequest.current) return;
    setOriginalError('');
    setNeedsICloud(false);
    if (originalSrc) {
      setShowOriginal(true);
      return;
    }
    const controller = new AbortController();
    originalRequest.current = controller;
    const { signal } = controller;
    setLoadingOriginal(true);
    let objectUrl: string | undefined;
    try {
      if (allowICloud) await api.downloadPhotosPreview(file.id, true, signal);
      const response = await fetch(mediaContentUrl(file.id, undefined, false, true), {
        signal: baidu ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        if (photos && !allowICloud && body.error === 'PHOTOS_LOCAL_MEDIA_UNAVAILABLE') {
          if (!signal.aborted) setNeedsICloud(true);
          return;
        }
        throw new Error(body.message || '无法加载原图');
      }
      if (response.headers.get('X-Cubby-Media-Quality') !== 'original') throw new Error('未能取得原图');
      const image = await response.blob();
      if (signal.aborted) return;
      objectUrl = URL.createObjectURL(image);
      const candidate = new Image();
      candidate.src = objectUrl;
      await candidate.decode().catch(() => { throw new Error('当前浏览器无法显示此原图'); });
      if (signal.aborted) return;
      originalObjectUrl.current = objectUrl;
      setOriginalSrc(objectUrl);
      setShowOriginal(true);
      objectUrl = undefined;
    } catch (error) {
      if (!signal.aborted) {
        setOriginalError(error instanceof Error && !['TimeoutError', 'TypeError'].includes(error.name)
          ? error.message : '无法加载原图，请重试');
      }
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      originalRequest.current = null;
      if (!signal.aborted) setLoadingOriginal(false);
    }
  };
  const download = async () => {
    setDownloading(true);
    setPreviewError('');
    try {
      await api.downloadPhotosPreview(file.id);
      setDownloaded(true);
      setFailed(false);
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : '无法从 iCloud 下载');
    } finally {
      setDownloading(false);
    }
  };
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => () => {
    originalRequest.current?.abort();
    if (originalObjectUrl.current) URL.revokeObjectURL(originalObjectUrl.current);
  }, []);
  useEffect(() => {
    if (!baiduImage || failed) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void (async () => {
      try {
        const response = await fetch(previewUrl, { signal: controller.signal });
        if (!response.ok) throw new Error('无法加载百度网盘预览');
        const image = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(image);
        setCloudImage({ url: previewUrl, src: objectUrl, quality: response.headers.get('X-Cubby-Media-Quality') });
      } catch {
        if (controller.signal.aborted) return;
        setPreviewError('无法加载百度网盘预览');
        setFailed(true);
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [baiduImage, previewUrl, failed]);
  useEffect(() => {
    if (!baidu || !file.mediaType || failed || (loaded && !buffering)) return;
    const timer = window.setTimeout(() => {
      setPreviewError('百度网盘响应超时，请重试');
      setFailed(true);
    }, 45_000);
    return () => window.clearTimeout(timer);
  }, [baidu, file.mediaType, failed, loaded, buffering, attempt]);
  const retry = () => {
    setAttempt((current) => current + 1);
    setLoaded(false);
    setBuffering(false);
    setVideoFrameShown(false);
    setFailed(false);
    setPreviewError('');
  };
  const mediaError = (unsupported = false) => {
    if (baidu) setPreviewError(unsupported ? '无法播放此网盘视频，可能是文件格式不受支持或网盘读取失败' : '无法加载百度网盘预览');
    setFailed(true);
  };
  return (
    <dialog className="catalog-dialog" ref={dialog} aria-labelledby="catalog-file-name" onClose={onClose}>
      <header>
        <h2 id="catalog-file-name">{file.name}</h2>
        {qualityLabel && (
          <div className="catalog-preview-controls">
            <span className="catalog-preview-quality" role="status">{qualityLabel}</span>
            {(qualityLabel === '低清图' || showOriginal) && (
              <button type="button" className="secondary-button" disabled={loadingOriginal}
                onClick={() => showOriginal ? setShowOriginal(false) : void viewOriginal()}>
                {loadingOriginal ? '正在加载原图…' : showOriginal ? '返回低清图' : '查看原图'}
              </button>
            )}
          </div>
        )}
        <button className="icon-button" aria-label="关闭详情" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {file.mediaType && (
        <div className="catalog-preview">
          {failed ? (
            <div className="photos-preview-error">
              <span role={previewError ? 'alert' : undefined}>{previewError || (photos && !downloaded ? '本机暂无可用预览' : '无法预览此文件')}</span>
              {photos && !downloaded && <button type="button" className="secondary-button" disabled={downloading}
                onClick={() => void download()}>{downloading ? '正在从 iCloud 下载…' : '允许从 iCloud 下载并预览'}</button>}
              {baidu && <button type="button" className="secondary-button" onClick={retry}>重试预览</button>}
            </div>
          ) : file.mediaType === 'video' ? (
            <video controls playsInline preload="metadata" aria-label={file.name}
              poster={baidu ? catalogThumbnailUrl(file.id) : undefined} src={previewUrl}
              onLoadedMetadata={() => setLoaded(true)} onWaiting={() => setBuffering(true)}
              onLoadedData={() => { if (!baidu) setVideoFrameShown(true); }}
              onPlaying={() => { setVideoFrameShown(true); setBuffering(false); }}
              onCanPlay={() => setBuffering(false)} onPause={() => setBuffering(false)}
              onError={(event) => mediaError(event.currentTarget.error?.code === 4)} />
          ) : imageSrc && (
            <img alt={file.name} src={showOriginal && originalSrc ? originalSrc : imageSrc}
              onLoad={() => setLoaded(true)} onError={() => {
                if (showOriginal) {
                  setShowOriginal(false);
                  setOriginalError('当前浏览器无法显示此原图');
                } else mediaError();
              }} />
          )}
          {baidu && !failed && (!loaded || buffering) && (
            <div className="catalog-preview-loading" role="status">
              <span><LoaderCircle size={16} className="spin" />{buffering && loaded ? '正在缓冲视频…' : '正在加载百度网盘预览…'}</span>
            </div>
          )}
        </div>
      )}
      {!failed && (needsICloud || originalError) && (
        <div className="catalog-original-message">
          {needsICloud && <button type="button" className="secondary-button"
            onClick={() => void viewOriginal(true)}>从 iCloud 下载原图</button>}
          {originalError && <span role="alert">{originalError}</span>}
        </div>
      )}
      <dl>
        <dt>存储节点</dt><dd>{nodeName}</dd>
        {!photos && <><dt>路径</dt><dd>{file.path}</dd></>}
        <dt>大小</dt><dd>{photos ? '未统计' : fileSize(file.size)}</dd>
        <dt>CLIP</dt><dd>{file.clipVectors ? `${file.clipVectors} 个向量 · ${file.clipModels.join('、')}` : '—'}</dd>
        <dt>标签</dt><dd>{file.tags.length ? file.tags.join('、') : '—'}</dd>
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
  const [match, setMatch] = useState<CatalogMatch | null>(null);
  const [page, setPage] = useState(0);
  const [nodes, setNodes] = useState<CatalogPage['nodes']>([]);
  const [files, setFiles] = useState<CatalogFile[]>([]);
  const [total, setTotal] = useState(0);
  const [coverage, setCoverage] = useState<CatalogSearchResult['coverage'] | null>(null);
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
    setCoverage(null);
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
        const result = await api.searchCatalog(query, nodeId, mediaType || null, match, signal);
        if (signal.aborted) return;
        setFiles(result.files);
        setCoverage(result.coverage);
      }
    };
    void load().catch((failure: unknown) => {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : query ? '搜索失败' : '读取文件清单失败');
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [query, nodeId, mediaType, match, page, refreshVersion, retry]);

  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.trim()) return;
    if (draft.trim() === query) setRetry((value) => value + 1);
    setQuery(draft.trim());
    setPage(0);
  };
  const clearQuery = () => { setDraft(''); setQuery(''); setMatch(null); setPage(0); };
  const indexed = nodes.filter((node) => node.status === 'indexed').length;
  const unavailable = nodes.filter((node) => node.status === 'unavailable').length;
  const nodeNames = new Map(nodes.map((node) => [node.id, node.name]));
  const storagePath = (file: CatalogFile) => file.nodePath || nodeNames.get(file.nodeId) || file.nodeId;
  const pageCount = Math.ceil(total / PAGE_SIZE);

  return (
    <div className="ui-workspace catalog-workspace">
      <div className="catalog-controls ui-surface">
        <form className="ui-search catalog-search" onSubmit={search}>
          <Search aria-hidden="true" size={21} strokeWidth={1.7} />
          <input aria-label="搜索文件、标签或画面" placeholder="输入文件名、路径、标签，或描述画面" maxLength={120}
            value={draft} onChange={(event) => setDraft(event.target.value)} />
          {(draft || query) && (
            <button className="icon-button" type="button" aria-label="清除搜索" onClick={clearQuery}><X size={16} /></button>
          )}
          <button className="primary-button" type="submit" disabled={!draft.trim() || (loading && nodes.length === 0)}>搜索</button>
        </form>
        <div className="catalog-toolbar">
          <CatalogFilterGroup label="文件类型" options={TYPES} value={mediaType}
            onChange={(type) => { setMediaType(type); setPage(0); }} />
          {query && <CatalogFilterGroup label="匹配方式" options={matchOptions} value={match} onChange={setMatch} />}
          <label className="catalog-node-filter">
            <Database size={15} aria-hidden="true" />
            <select aria-label="存储节点" value={nodeId} onChange={(event) => { setNodeId(event.target.value); setPage(0); }}>
              <option value="">全部节点</option>
              {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}{nodeStatus[node.status]}</option>)}
            </select>
          </label>
        </div>
      </div>
      <div className="ui-toolbar catalog-summary">
        <h2>{query ? `“${query}” · 搜索结果` : '文件清单'}</h2>
        <div role="status">
          {!loading && !error && (query ? `${files.length} 个结果` : `${numberFormat.format(total)} 个文件`)}
          {!query && nodes.length > 0 && <span>文件清单可用：{indexed}/{nodes.length} 个节点{unavailable > 0 && ` · ${unavailable} 个暂不可读取`}</span>}
          {query && coverage && <span>文件清单可搜：{coverage.fileNodes}/{coverage.totalNodes} 个节点</span>}
          {query && coverage && mediaType !== 'other' && (
            <span>媒体画面可搜：{coverage.visualNodes}/{coverage.totalNodes} 个节点
              {coverage.visualUnavailable && (coverage.visualNodes ? ' · 部分画面搜索暂不可用' : ' · 画面搜索暂不可用')}</span>
          )}
        </div>
      </div>
      {loading ? (
        <WorkspaceState kind="loading" title={query ? '正在搜索…' : '正在读取文件清单…'} />
      ) : error ? (
        <WorkspaceState kind="error" title={error} action={<button className="ghost-button" onClick={() => setRetry((value) => value + 1)}>重试</button>} />
      ) : files.length === 0 ? (
        <WorkspaceState icon={query ? Search : Database}
          title={query ? (match ? `没有「${matchLabels[match]}」的结果` : '没找到足够相关的结果') : '当前范围的文件清单为空'}
          detail={query ? (match ? '可切换匹配方式，或扩大搜索范围。' : '试试更短的关键词，或扩大搜索范围。') : undefined} />
      ) : (
        <div className="ui-table-surface">
          <table className="ui-table catalog-table">
            <thead><tr><th scope="col">文件 / 路径</th><th scope="col">存储节点</th><th scope="col">CLIP</th><th scope="col">标签</th><th scope="col" className="catalog-file-stat">修改日期</th><th scope="col" className="catalog-file-stat">大小</th></tr></thead>
            <tbody>
              {files.map((file) => (
                <tr key={file.id}>
                  <td>
                    <button className="catalog-file" onClick={() => setSelected(file)} title={file.sourceType === 'photos' ? file.name : file.path}>
                      <FileThumbnail file={file} />
                      <span>
                        <strong>{file.name}</strong><small>{file.sourceType === 'photos' ? '系统图库' : file.path}</small>
                        {!!file.matches?.length && <span className="catalog-match-labels">
                          {file.matches.map((match) => <span key={match}>{matchLabels[match]}</span>)}
                        </span>}
                      </span>
                      {file.timestampS != null && <span className="catalog-timecode">{file.timestampS.toFixed(1)}s</span>}
                    </button>
                  </td>
                  <td className="catalog-source" title={storagePath(file)}>{storagePath(file)}</td>
                  <td className="catalog-clip">{file.clipVectors
                    ? <span title={file.clipModels.join('、')}>{file.clipVectors} 个向量</span> : '—'}</td>
                  <td>{file.tags.length ? (
                    <div className="catalog-tags" title={file.tags.join('、')}>
                      {file.tags.slice(0, 3).map((tag) => <span key={tag}>{tag}</span>)}
                      {file.tags.length > 3 && <small>+{file.tags.length - 3}</small>}
                    </div>
                  ) : '—'}</td>
                  <td className="catalog-file-stat">{file.modifiedAt ? dateFormat.format(new Date(file.modifiedAt)) : '—'}</td>
                  <td className="catalog-file-stat">{file.sourceType === 'photos' ? '未统计' : fileSize(file.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!query && !loading && !error && (
        <WorkspacePagination label="文件清单分页" page={page} count={pageCount} onChange={setPage} />
      )}
      {selected && <FileDetails key={selected.id} file={selected} nodeName={storagePath(selected)} onClose={() => setSelected(null)} />}
    </div>
  );
}
