import { AlertCircle, ChevronLeft, ChevronRight, CirclePlus, LoaderCircle, Pencil, Search, Tag, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import type { MediaTag, MediaTagList } from './types';
import './media-tags.css';

type Editor = { action: 'create' } | { action: 'rename' | 'delete'; tag: MediaTag };
const PAGE_SIZE = 30;
const number = new Intl.NumberFormat('zh-CN');

export function MediaTagsWorkspace({ refreshVersion }: { refreshVersion: number }) {
  const [data, setData] = useState<MediaTagList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState('');
  const lastRefresh = useRef(0);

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
  const lastPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const updateQuery = (value: string) => { setQuery(value); setPage(0); };

  return (
    <div className="media-tags-workspace">
      <div className="media-tags-toolbar">
        <div className="media-tags-search">
          <Search size={18} aria-hidden="true" />
          <input type="text" aria-label="搜索媒体标签" placeholder="按标签名称搜索" value={query}
            onChange={(event) => updateQuery(event.target.value)} />
          {query && <button className="icon-button" type="button" aria-label="清除搜索" onClick={() => updateQuery('')}><X size={15} /></button>}
        </div>
        <button className="primary-button" disabled={loading || !data || Boolean(error)} onClick={() => setEditor({ action: 'create' })}>
          <CirclePlus size={17} />新建标签
        </button>
      </div>
      <div className="media-tags-summary" role="status">
        {data && <strong>{search ? `找到 ${number.format(filtered.length)} / ` : '共 '}{number.format(data.tags.length)} 个标签</strong>}
        {notice && <span>{notice}</span>}
      </div>
      {!!data?.unavailableNodes && (
        <p className="media-tags-coverage"><AlertCircle size={15} />{data.unavailableNodes} 个节点暂无法读取，关联文件数可能不完整。</p>
      )}
      {loading ? (
        <div className="catalog-empty" role="status"><LoaderCircle className="spin" size={20} />正在读取媒体标签…</div>
      ) : error ? (
        <div className="catalog-empty" role="alert"><strong>无法读取媒体标签</strong><span>{error}</span>
          <button className="secondary-button" onClick={() => setRetry((value) => value + 1)}>重试</button>
        </div>
      ) : !filtered.length ? (
        <div className="catalog-empty">
          <Tag size={23} /><strong>{search ? '没有匹配的标签' : '还没有媒体标签'}</strong>
          <span>{search ? '试试其他关键词。' : '可以新建标签，或在节点中分析图片和视频。'}</span>
        </div>
      ) : (
        <>
          <div className="media-tags-table-wrap">
            <table className="media-tags-table">
              <thead><tr><th scope="col">标签名称</th><th scope="col">关联文件数</th><th scope="col">操作</th></tr></thead>
              <tbody>
                {filtered.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE).map((tag) => (
                  <tr key={tag.name}>
                    <td><span className="media-tag-name"><Tag size={15} aria-hidden="true" />{tag.name}</span></td>
                    <td>{number.format(tag.fileCount)}</td>
                    <td><div className="media-tag-actions">
                      <button className="icon-button" aria-label={`编辑标签：${tag.name}`} title="编辑标签" onClick={() => setEditor({ action: 'rename', tag })}><Pencil size={15} /></button>
                      <button className="icon-button" aria-label={`删除标签：${tag.name}`} title="删除标签" onClick={() => setEditor({ action: 'delete', tag })}><Trash2 size={15} /></button>
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {lastPage > 0 && <div className="catalog-pagination" aria-label="分页">
            <button className="icon-button" aria-label="上一页" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={17} /></button>
            <span>{currentPage + 1} / {lastPage + 1}</span>
            <button className="icon-button" aria-label="下一页" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}><ChevronRight size={17} /></button>
          </div>}
        </>
      )}
      {editor && <MediaTagEditor editor={editor} onClose={() => setEditor(null)} onSaved={(result, name) => {
        setData(result);
        setEditor(null);
        setPage(editor.action === 'delete' ? currentPage : 0);
        if (editor.action !== 'delete') setQuery(name);
        setNotice({ create: '标签已新建', rename: '标签已更新', delete: '标签已删除' }[editor.action]);
      }} />}
    </div>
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
      setError(failure instanceof Error ? failure.message : '无法保存标签');
      setSaving(false);
    }
  };

  return (
    <dialog ref={dialog} className="catalog-dialog media-tag-dialog" aria-labelledby="media-tag-dialog-title"
      onClose={onClose} onCancel={(event) => { if (saving) event.preventDefault(); }}>
      <header><h2 id="media-tag-dialog-title">{deleting ? '删除标签' : creating ? '新建标签' : '编辑标签'}</h2></header>
      <form onSubmit={submit}>
        {deleting ? (
          <p className="media-tag-delete-copy">删除「{original}」会移除它与媒体文件的关联。原文件和 CLIP 向量会保留。</p>
        ) : (
          <label className="media-tag-field">标签名称
            <input autoFocus required value={name} onChange={(event) => setName(event.target.value)} disabled={saving} />
          </label>
        )}
        {error && <p className="media-tag-error" role="alert">{error}</p>}
        <footer className="dialog-actions">
          <button className="secondary-button" type="button" autoFocus={deleting} disabled={saving} onClick={() => dialog.current?.close()}>取消</button>
          <button className={deleting ? 'danger-button' : 'primary-button'} type="submit" disabled={saving || (!deleting && !name.trim())}>
            {saving ? '正在保存…' : deleting ? '删除标签' : '保存标签'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
