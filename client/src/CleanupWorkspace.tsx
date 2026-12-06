import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, FileImage, FolderOpen, HardDrive, RefreshCw, ScanLine, Trash2 } from 'lucide-react';
import { api, ApiRequestError } from './api';
import { CleanupCheckProgress, useCleanupCheck } from './cleanup-check';
import { FileDetails, FileThumbnail, fileSize } from './CatalogWorkspace';
import type { CleanupCategory, CleanupDeleteTarget, CleanupFile, CleanupPage } from './types';
import { WorkspacePagination, WorkspaceState } from './workspace-ui';
import './cleanup.css';

const PAGE_SIZE = 40;
const MIB = 1024 ** 2;
const TABS = [
  { id: 'duplicates', name: '重复文件', icon: Copy },
  { id: 'quality', name: '低质量文件', icon: FileImage },
  { id: 'screenshots', name: '截屏', icon: ScanLine },
  { id: 'large', name: '超大文件', icon: HardDrive },
] as const;
const RULES = {
  quality: '按已知原始分辨率筛选：图片长边低于 800 px，视频短边低于 480 px。',
  screenshots: '根据常见截屏文件名或「屏幕截图」标签识别候选文件。',
  large: '按文件大小从大到小排列。',
};
const REASONS = { filename: '文件名匹配', tag: '屏幕截图标签', size: '', resolution: '' };
const THRESHOLDS = [[100, '100 MiB'], [500, '500 MiB'], [1024, '1 GiB'], [5120, '5 GiB'], [10240, '10 GiB']] as const;
const checkedTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function cleanupSelection(category: CleanupCategory) {
  try {
    const saved = JSON.parse(localStorage.getItem(`cubby.cleanup.${category}`) ?? '{}');
    return {
      nodeId: typeof saved?.nodeId === 'string' ? saved.nodeId : '',
      minMiB: THRESHOLDS.some(([value]) => value === saved?.minMiB) ? Number(saved.minMiB) : 1024,
    };
  } catch { return { nodeId: '', minMiB: 1024 }; }
}

export type CleanupTab = CleanupCategory | 'duplicates';

function CleanupTabs({ category, onChange }: { category: CleanupTab; onChange: (category: CleanupTab) => void }) {
  return (
    <div className="ui-options cleanup-tabs" role="group" aria-label="清理分类">
      {TABS.map(({ id, name, icon: TabIcon }) => (
        <button key={id} type="button" aria-pressed={id === category} onClick={() => onChange(id)}>
          <TabIcon size={17} />{name}
        </button>
      ))}
    </div>
  );
}

export function CleanupWorkspace({ category, onChange, children, revision, onDeleted }: {
  category: CleanupTab; onChange: (category: CleanupTab) => void; children: ReactNode;
  revision: number; onDeleted: () => void;
}) {
  return (
    <div className="ui-workspace cleanup-workspace">
      <div className="ui-toolbar"><CleanupTabs category={category} onChange={onChange} /></div>
      {category === 'duplicates' && children}
      {TABS.map((tab) => tab.id === 'duplicates' ? null : (
        <CleanupCandidates key={tab.id} tab={tab} active={category === tab.id} revision={revision} onDeleted={onDeleted} />
      ))}
    </div>
  );
}

function CleanupCandidates({ tab, active, revision, onDeleted }: {
  tab: Exclude<(typeof TABS)[number], { id: 'duplicates' }>; active: boolean; revision: number; onDeleted: () => void;
}) {
  const { id: category, icon: Icon } = tab;
  const [{ nodeId, minMiB }, setSelection] = useState(() => cleanupSelection(category));
  const page = useRef(0);
  const [result, setResult] = useState<CleanupPage | null>(null);
  const [selected, setSelected] = useState<CleanupFile | null>(null);
  const [deletingFile, setDeletingFile] = useState<CleanupFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const check = useCleanupCheck(category, nodeId, minMiB * MIB, active);

  const select = (next: { nodeId: string; minMiB: number }) => {
    page.current = 0;
    setSelection(next);
    setLoading(true);
    setError('');
    try { localStorage.setItem(`cubby.cleanup.${category}`, JSON.stringify(next)); } catch { /* Optional preference. */ }
  };

  const readPage = useCallback(async (nextPage: number) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    try {
      const next = await api.cleanup(category, nodeId, minMiB * MIB, nextPage * PAGE_SIZE, PAGE_SIZE, controller.signal);
      if (controller.signal.aborted) return;
      page.current = Math.floor(next.offset / PAGE_SIZE);
      setResult(next);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取清理候选文件');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [category, minMiB, nodeId]);

  useEffect(() => {
    if (active) void readPage(page.current);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [active, readPage, revision, check.completedId]);

  if (!active) return null;
  const nodes = result?.nodes ?? [];
  const indexed = nodes.filter((node) => node.status === 'indexed' || node.id === nodeId);
  const missing = nodes.filter((node) => node.status !== 'indexed').length;
  const total = result?.total ?? 0;
  const checkedAt = result?.checkedAt;
  const busy = loading || check.checking;

  return (
        <section aria-label={tab.name}>
          <div className="ui-toolbar">
            <div className="cleanup-summary" aria-live="polite">
              <strong>{loading || error || !checkedAt ? '候选文件' : `${total.toLocaleString('zh-CN')} 个候选文件`}</strong>
              <span>{RULES[category]}</span>
              {category === 'quality' && <span>百度网盘图片的预览尺寸不参与判断。</span>}
              {!loading && !error && checkedAt && <span>上次检查：{checkedTime.format(new Date(checkedAt))}</span>}
              {!loading && !error && checkedAt && !nodeId && missing > 0 && <span>{missing} 个节点或子目录的清单未就绪。</span>}
            </div>
            <div className="cleanup-filters">
              {category === 'large' && (
                <label className="catalog-node-filter">最小大小
                  <select value={minMiB} disabled={busy} onChange={(event) => select({ nodeId, minMiB: Number(event.target.value) })}>
                    {THRESHOLDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </label>
              )}
              <label className="catalog-node-filter">存储节点
                <select value={nodeId} disabled={busy || (!nodes.length && !nodeId)} onChange={(event) => select({ nodeId: event.target.value, minMiB })}>
                  <option value="">全部节点</option>
                  {indexed.map((node) => <option key={node.id} value={node.id}>{node.nodePath || node.name}</option>)}
                  {nodeId && !indexed.some((node) => node.id === nodeId) && <option value={nodeId}>节点已不可用</option>}
                </select>
              </label>
              <button type="button" className="primary-button" onClick={() => { page.current = 0; void check.start(); }} disabled={busy}>
                <RefreshCw size={16} className={check.checking ? 'spin' : ''} />{check.checking ? '正在检查…' : checkedAt ? '重新检查' : '开始检查'}
              </button>
            </div>
          </div>
          {check.error && !check.checking && <div className="task-error" role="alert">{check.error}</div>}
          {check.checking ? <CleanupCheckProgress task={check.task} title="正在准备检查" />
            : loading ? <WorkspaceState kind="loading" title="读取上次检查结果" />
            : error ? <WorkspaceState kind="error" title={error}
              action={<button type="button" className="ghost-button" onClick={() => void readPage(page.current)}>读取上次结果</button>} />
            : !checkedAt ? <WorkspaceState icon={Icon} title="尚未检查" />
            : !result?.files.length ? <WorkspaceState icon={Icon} title="没有找到符合条件的文件" />
            : (
              <>
                <div className="ui-table-surface">
                  <table className="ui-table catalog-table cleanup-table">
                    <thead><tr><th scope="col">文件 / 路径</th><th scope="col">存储节点</th>{category !== 'large' && <th scope="col">{category === 'quality' ? '分辨率' : '识别依据'}</th>}<th scope="col">大小</th><th scope="col" className="cleanup-file-action">操作</th></tr></thead>
                    <tbody>
                      {result.files.map((file) => (
                        <tr key={file.id}>
                          <td><button type="button" className="catalog-file" onClick={() => setSelected(file)} title={file.path}>
                            <FileThumbnail file={file} /><span><strong>{file.name}</strong><small>{file.path}</small></span>
                          </button></td>
                          <td className="catalog-source" title={file.nodePath}>{file.nodePath || nodes.find((node) => node.id === file.nodeId)?.name || '节点不可用'}</td>
                          {category !== 'large' && <td>{file.reason === 'resolution' ? `${file.width} × ${file.height}` : REASONS[file.reason]}</td>}
                          <td>{fileSize(file.size)}</td>
                          <td className="cleanup-file-action"><div className="cleanup-row-actions">
                            <CleanupRevealButton file={file} />
                            <CleanupDeleteButton file={file} onClick={() => setDeletingFile(file)} />
                          </div></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <WorkspacePagination label="候选文件分页" page={page.current} count={Math.ceil(total / PAGE_SIZE)}
                  onChange={(next) => void readPage(next)} />
              </>
            )}
          {selected && <FileDetails file={selected} nodeName={selected.nodePath || selected.nodeId} onClose={() => setSelected(null)} />}
          {deletingFile && <CleanupDeleteDialog file={deletingFile} location={deletingFile.nodePath}
            onClose={() => setDeletingFile(null)} onDeleted={onDeleted} />}
        </section>
  );
}

export function CleanupRevealButton({ file }: { file: CleanupDeleteTarget }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  if (!file.canReveal) return null;
  const reveal = async () => {
    setPending(true);
    setError('');
    try {
      await api.revealCleanupFile(file.nodeId, file.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开文件夹');
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="cleanup-reveal-control">
      <button type="button" className="ghost-button cleanup-reveal-button" disabled={pending} onClick={() => void reveal()}
        aria-label={`打开 ${file.name} 所在文件夹`} title="在 Finder 中定位文件">
        <FolderOpen size={13} aria-hidden="true" />{pending ? '正在打开…' : '打开文件夹'}
      </button>
      {error && <small className="cleanup-reveal-error" role="alert">{error}</small>}
    </div>
  );
}

export function CleanupDeleteButton({ file, disabled, onClick }: {
  file: CleanupDeleteTarget; disabled?: boolean; onClick: () => void;
}) {
  const unavailable = file.deleteUnavailable;
  return (
    <span className="cleanup-delete-control" title={unavailable || `删除 ${file.name}`}>
      <button type="button" className="ghost-button cleanup-delete-button"
        aria-label={`删除 ${file.name}${unavailable ? `：${unavailable}` : ''}`}
        disabled={disabled || !!unavailable || !file.deleteVersion} onClick={onClick}>
        <Trash2 size={13} aria-hidden="true" />删除
      </button>
    </span>
  );
}

export function CleanupDeleteDialog({ file, location, context, onClose, onDeleted }: {
  file: CleanupDeleteTarget;
  location: string | null;
  context?: { snapshotId: string; groupId: string };
  onClose: () => void;
  onDeleted: () => void | Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const safeButton = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [result, setResult] = useState<{ tone: 'error' | 'warning' | 'success'; title: string; detail?: string } | null>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    safeButton.current?.focus();
    return () => element.close();
  }, []);
  useEffect(() => { if (result) safeButton.current?.focus(); }, [result]);

  const confirm = async () => {
    setDeleting(true);
    try {
      const { warning } = await api.deleteCleanupFile(file.nodeId, file.id, file.deleteVersion, context);
      setResult({ tone: warning ? 'warning' : 'success', title: '文件已删除', detail: warning ?? undefined });
      try {
        await onDeleted();
      } catch {
        setResult({ tone: 'warning', title: '文件已删除', detail: '无法刷新检查结果，请重新打开此分类。' });
      }
    } catch (cause) {
      const rejected = cause instanceof ApiRequestError && [400, 409, 415].includes(cause.status);
      setResult({
        tone: 'error', title: rejected ? '未删除文件' : '无法确认删除结果',
        detail: cause instanceof Error ? cause.message : '请核实文件是否仍存在。',
      });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <dialog className="dialog duplicate-cleanup-dialog" ref={dialog} aria-labelledby="cleanup-delete-title"
      onCancel={(event) => { event.preventDefault(); if (!deleting) onClose(); }}>
      <header className="dialog-head"><h2 id="cleanup-delete-title">删除文件</h2></header>
      <div className="dialog-form">
        <div className="duplicate-cleanup-base"><strong>{file.name}</strong>
          <span>{[location, file.path].filter(Boolean).join(' / ')}</span></div>
        {result ? (
          <div className="duplicate-cleanup-result" data-tone={result.tone} role={result.tone === 'success' ? 'status' : 'alert'}>
            <strong>{result.title}</strong>{result.detail && <p>{result.detail}</p>}
          </div>
        ) : <p role="status">{deleting ? '正在校验并删除文件…' : '此文件将被永久删除，无法撤销。'}</p>}
        <div className="dialog-actions">
          <button ref={safeButton} type="button" className="ghost-button" disabled={deleting}
            onClick={onClose}>{result ? '关闭' : '取消'}</button>
          {!result && <button type="button" className="danger-button" disabled={deleting}
            onClick={() => void confirm()}>{deleting ? '正在删除…' : '确认删除'}</button>}
        </div>
      </div>
    </dialog>
  );
}
