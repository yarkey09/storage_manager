import { AlertCircle, CirclePlus, Images, Pencil, Play, Search, Tag, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { FileDetails, FileThumbnail } from './CatalogWorkspace';
import type { CatalogFile, CatalogPage, MediaTag, MediaTagList } from './types';
import { WorkspacePagination, WorkspaceState } from './workspace-ui';
import './media-tags.css';

type Editor = { action: 'create' } | { action: 'rename' | 'delete'; tag: MediaTag };
const PAGE_SIZE = 24;
const number = new Intl.NumberFormat('zh-CN');

export function MediaTagsWorkspace({ refreshVersion }: { refreshVersion: number }) {
  const [data, setData] = useState<MediaTagList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState('');
  const [retry, setRetry] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState('');
  const lastRefresh = useRef(0);
  const categoryList = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api.mediaTags(refreshVersion > lastRefresh.current || retry > 0, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        lastRefresh.current = refreshVersion;
        setData(result);
      })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [refreshVersion, retry]);

  const search = query.trim().toLocaleLowerCase();
  const filtered = (data?.tags ?? []).filter(({ name }) => name.toLocaleLowerCase().includes(search));
  const active = filtered.find(({ name }) => name === selection) ?? filtered[0];
  const groups = [
    { label: '有文件', tags: filtered.filter(({ fileCount }) => fileCount > 0) },
    { label: '暂无文件', tags: filtered.filter(({ fileCount }) => fileCount === 0) },
  ];

  useEffect(() => {
    categoryList.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    if (results.current) results.current.scrollTop = 0;
  }, [active?.name]);

  return (
    <div className="ui-workspace media-tags-workspace">
      <aside className="ui-surface category-sidebar" aria-labelledby="category-list-title">
        <div className="category-sidebar-header">
          <div className="category-sidebar-heading">
            <h2 id="category-list-title">类别 <small>{data && `${search ? `${number.format(filtered.length)} / ` : ''}${number.format(data.tags.length)}`}</small></h2>
            <button className="secondary-button" disabled={loading || !data || Boolean(error)} onClick={() => setEditor({ action: 'create' })}>
              <CirclePlus size={15} />新建
            </button>
          </div>
          <div className="ui-search media-tags-search">
            <Search size={16} aria-hidden="true" />
            <input type="text" aria-label="搜索类别" placeholder="搜索类别" value={query} onChange={(event) => setQuery(event.target.value)} />
            {query && <button className="icon-button" type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={15} /></button>}
          </div>
        </div>
        <div className="category-list" ref={categoryList}>
          {groups.filter(({ tags }) => tags.length).map(({ label, tags }) => (
            <section key={label} aria-label={label}>
              <h3>{label}<small>{number.format(tags.length)}</small></h3>
              <ul>
                {tags.map((tag) => (
                  <li key={tag.name}>
                    <button type="button" aria-pressed={active?.name === tag.name} onClick={() => setSelection(tag.name)}>
                      <span>{tag.name}</span><small aria-label={`${tag.fileCount} 个关联文件`}>{number.format(tag.fileCount)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </aside>
      <section className="category-results" aria-label="关联文件" ref={results}>
        {!!data?.unavailableNodes && (
          <p className="media-tags-coverage"><AlertCircle size={15} />{data.unavailableNodes} 个节点暂无法读取，关联文件可能不完整。</p>
        )}
        <div className="category-notice" role="status">{notice}</div>
        {loading ? (
          <WorkspaceState kind="loading" title="正在读取类别…" />
        ) : error ? (
          <WorkspaceState kind="error" title="无法读取类别" detail={error}
            action={<button className="ghost-button" onClick={() => setRetry((value) => value + 1)}>重试</button>} />
        ) : active ? (
          <CategoryFiles key={active.name} tag={active} edit={setEditor} />
        ) : (
          <WorkspaceState icon={Tag} title={search ? '没有匹配的类别' : '暂无类别'} />
        )}
      </section>
      {editor && <MediaTagEditor editor={editor} onClose={() => setEditor(null)} onSaved={(result, name) => {
        setData(result);
        setEditor(null);
        if (editor.action !== 'delete') { setSelection(name); setQuery(''); }
        else setSelection('');
        setNotice({ create: '类别已新建', rename: '类别已更新', delete: '类别已删除' }[editor.action]);
      }} />}
    </div>
  );
}

function CategoryFiles({ tag, edit }: { tag: MediaTag; edit: (editor: Editor) => void }) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<CatalogPage | null>(null);
  const [loading, setLoading] = useState(tag.fileCount > 0);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<CatalogFile | null>(null);
  const heading = useRef<HTMLElement>(null);
  const { name, fileCount } = tag;

  useEffect(() => {
    if (!fileCount) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api.categoryFiles(name, page * PAGE_SIZE, PAGE_SIZE, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        const lastPage = Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1);
        if (page > lastPage) { setPage(lastPage); return; }
        setResult(data);
        setLoading(false);
      })
      .catch((failure: Error) => {
        if (controller.signal.aborted) return;
        setError(failure.message);
        setLoading(false);
      });
    return () => controller.abort();
  }, [name, fileCount, page, retry]);

  const nodeNames = new Map(result?.nodes.map(({ id, name }) => [id, name]));
  const source = (file: CatalogFile) => file.nodePath || nodeNames.get(file.nodeId) || file.nodeId;
  const total = fileCount ? result?.total ?? fileCount : 0;
  const pageCount = Math.ceil(total / PAGE_SIZE);
  const changePage = (next: number) => {
    heading.current?.scrollIntoView({ block: 'start' });
    setLoading(true);
    setPage(next);
  };

  return (
    <>
      <header className="ui-toolbar category-results-header" ref={heading}>
        <div><h2>{name}</h2><p>{number.format(total)} 个关联文件</p></div>
        <div className="media-tag-actions">
          <button className="icon-button" aria-label={`编辑类别：${name}`} title="编辑类别" onClick={() => edit({ action: 'rename', tag })}><Pencil size={16} /></button>
          <button className="icon-button" aria-label={`删除类别：${name}`} title="删除类别" onClick={() => edit({ action: 'delete', tag })}><Trash2 size={16} /></button>
        </div>
      </header>
      {loading ? (
        <WorkspaceState kind="loading" title="正在读取关联文件…" />
      ) : error ? (
        <WorkspaceState kind="error" title="无法读取关联文件" detail={error}
          action={<button className="ghost-button" onClick={() => { setLoading(true); setRetry((value) => value + 1); }}>重试</button>} />
      ) : !fileCount || !result?.files.length ? (
        <WorkspaceState icon={Images} title="此类别暂无关联文件" />
      ) : (
        <>
          <ul className="category-gallery">
            {result.files.map((file) => (
              <li key={file.id}>
                <button className="category-file" type="button" title={file.path} onClick={() => setSelected(file)}>
                  <span className="category-file-image">
                    <FileThumbnail file={file} />
                    {file.mediaType === 'video' && <span className="category-file-video" aria-label="视频"><Play size={12} fill="currentColor" /></span>}
                  </span>
                  <strong>{file.name}</strong>
                  <small title={source(file)}>{source(file)}</small>
                </button>
              </li>
            ))}
          </ul>
          <WorkspacePagination label="关联文件分页" page={page} count={pageCount} onChange={changePage} />
        </>
      )}
      {selected && <FileDetails key={selected.id} file={selected} nodeName={source(selected)} onClose={() => setSelected(null)} />}
    </>
  );
}

function MediaTagEditor({ editor, onClose, onSaved }: {
  editor: Editor; onClose: () => void; onSaved: (result: MediaTagList, name: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const original = 'tag' in editor ? editor.tag.name : '';
  const [name, setName] = useState(original);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const deleting = editor.action === 'delete';
  const creating = editor.action === 'create';
  useEffect(() => { dialog.current?.showModal(); }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const value = name.trim();
    if (!deleting && (!value || [...value].length > 64)) { setError('请输入 1–64 个字符'); return; }
    setError('');
    setSaving(true);
    try {
      const result = await api.editMediaTag(deleting ? 'DELETE' : creating ? 'POST' : 'PATCH',
        creating ? value : original, editor.action === 'rename' ? value : undefined);
      onSaved(result, value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法保存类别');
      setSaving(false);
    }
  };

  return (
    <dialog ref={dialog} className="catalog-dialog media-tag-dialog" aria-labelledby="media-tag-dialog-title"
      onClose={onClose} onCancel={(event) => { if (saving) event.preventDefault(); }}>
      <header><h2 id="media-tag-dialog-title">{deleting ? '删除类别' : creating ? '新建类别' : '编辑类别'}</h2></header>
      <form onSubmit={submit}>
        {deleting ? (
          <p className="media-tag-delete-copy">删除「{original}」会移除它与媒体文件的关联。原文件和 CLIP 向量会保留。</p>
        ) : (
          <label className="media-tag-field">类别名称
            <input autoFocus required value={name} onChange={(event) => setName(event.target.value)} disabled={saving} />
          </label>
        )}
        {error && <p className="media-tag-error" role="alert">{error}</p>}
        <footer className="dialog-actions">
          <button className="secondary-button" type="button" autoFocus={deleting} disabled={saving} onClick={() => dialog.current?.close()}>取消</button>
          <button className={deleting ? 'danger-button' : 'primary-button'} type="submit" disabled={saving || (!deleting && !name.trim())}>
            {saving ? '正在保存…' : deleting ? '删除类别' : '保存类别'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
