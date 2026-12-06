import { AlertCircle, ChevronLeft, ChevronRight, LoaderCircle, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function WorkspaceState({ kind = 'empty', icon, title, detail, action, variant }: {
  kind?: 'empty' | 'loading' | 'error';
  icon?: LucideIcon;
  title: string;
  detail?: string;
  action?: ReactNode;
  variant?: 'inline' | 'fill';
}) {
  const Icon = kind === 'loading' ? LoaderCircle : kind === 'error' ? AlertCircle : icon;
  return (
    <div className={`ui-state${variant ? ` ui-state--${variant}` : ''}`} data-kind={kind}
      role={kind === 'loading' ? 'status' : kind === 'error' ? 'alert' : undefined}>
      {Icon && <Icon className={kind === 'loading' ? 'spin' : undefined} size={24} strokeWidth={1.6} aria-hidden="true" />}
      <div className="ui-state-copy">
        <strong>{title}</strong>
        {detail && <span>{detail}</span>}
      </div>
      {action}
    </div>
  );
}

export function WorkspacePagination({ page, count, onChange, label = '分页', pending = false }: {
  page: number;
  count: number;
  onChange: (page: number) => void;
  label?: string;
  pending?: boolean;
}) {
  if (count <= 1) return null;
  return (
    <nav className="ui-pagination" aria-label={label} aria-busy={pending}>
      <button type="button" className="icon-button" aria-label="上一页" disabled={pending || page === 0}
        onClick={() => onChange(page - 1)}><ChevronLeft size={17} /></button>
      <span className="ui-meta" aria-live="polite">{page + 1} / {count}</span>
      <button type="button" className="icon-button" aria-label="下一页" disabled={pending || page + 1 >= count}
        onClick={() => onChange(page + 1)}><ChevronRight size={17} /></button>
    </nav>
  );
}
