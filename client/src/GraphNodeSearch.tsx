import { LocateFixed, Search } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DirectoryEntry, DirectoryTopology, GraphNode, NodeStatus } from './types';

type SearchResult = { node: GraphNode; entry?: DirectoryEntry; name: string; path: string };
const RESULT_LIMIT = 30;

export function GraphNodeSearch({ nodes, statuses, directories, onLocate }: {
  nodes: GraphNode[];
  statuses: Record<string, NodeStatus>;
  directories: Record<string, DirectoryTopology>;
  onLocate: (node: GraphNode, entry?: DirectoryEntry) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLLIElement>(null);
  const index = useMemo(() => nodes.flatMap((node): SearchResult[] => [
    { node, name: node.name, path: statuses[node.id]?.root ?? '' },
    ...(directories[node.id]?.entries ?? []).map((entry) => ({
      node, entry, name: entry.label ?? entry.name, path: entry.location,
    })),
  ]).map((item) => ({
    item,
    name: item.name.toLowerCase(),
    original: item.entry?.name.toLowerCase() ?? '',
    path: item.path.toLowerCase(),
    relativePath: item.entry?.path.toLowerCase() ?? '',
  })).sort((a, b) => a.item.name.localeCompare(b.item.name, 'zh-CN')
    || a.item.path.localeCompare(b.item.path, 'zh-CN')), [nodes, statuses, directories]);

  const term = query.trim().toLowerCase();
  const { results, total } = useMemo(() => {
    const ranks: SearchResult[][] = [[], [], [], []];
    let count = 0;
    for (const { item, name, original, path, relativePath } of index) {
      const rank = !term ? (item.entry ? -1 : 0)
        : name === term || original === term || path === term || relativePath === term ? 0
          : name.startsWith(term) || original.startsWith(term) ? 1
            : name.includes(term) || original.includes(term) ? 2
              : path.includes(term) || relativePath.includes(term) ? 3 : -1;
      if (rank < 0) continue;
      count++;
      if (ranks[rank].length < RESULT_LIMIT) ranks[rank].push(item);
    }
    return { results: ranks.flat().slice(0, RESULT_LIMIT), total: count };
  }, [index, term]);
  const activeIndex = open && active < results.length ? active : -1;
  const coverage = nodes.some((node) => directories[node.id]?.state === 'running')
    ? '正在读取部分节点的目录，结果会陆续更新'
    : nodes.some((node) => node.enabled && directories[node.id]?.state !== 'ready')
      ? '部分目录尚未读全，当前仅搜索已读取的目录' : '';

  const close = () => { setOpen(false); setActive(-1); };

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const choose = ({ node, entry }: SearchResult) => {
    close();
    setQuery('');
    onLocate(node, entry);
  };

  return (
    <div className="graph-node-search" ref={rootRef}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
      <div className="ui-search graph-node-search-field">
        <Search size={16} aria-hidden="true" />
        <input
          type="text"
          role="combobox"
          aria-label="查找节点"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          placeholder="查找节点"
          autoComplete="off"
          value={query}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(event) => { setQuery(event.target.value); setOpen(true); setActive(-1); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && open) {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
              if (results.length) {
                const next = activeIndex + (event.key === 'ArrowDown' ? 1 : -1);
                setActive(next < 0 ? results.length - 1 : next % results.length);
              }
            } else if (event.key === 'Enter' && open && results.length) {
              event.preventDefault();
              choose(results[Math.max(0, activeIndex)]);
            }
          }}
        />
      </div>
      {open && (
        <div className="graph-node-search-popover">
          <div className="graph-node-search-caption" role="status">
            {term ? (total ? `找到 ${total} 个节点${total > RESULT_LIMIT ? `，显示前 ${RESULT_LIMIT} 个` : ''}` : '没有匹配的节点') : '存储节点 · 输入名称或路径查找子目录'}
          </div>
          <ul className="graph-node-search-results" id={listId} role="listbox" aria-label="节点搜索结果">
            {results.map((item, index) => (
              <li id={`${listId}-${index}`} key={item.entry?.id ?? item.node.id}
                role="option" aria-selected={index === activeIndex} tabIndex={-1}
                ref={index === activeIndex ? activeRef : undefined}
                title={item.path || item.node.id}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(item)}>
                <LocateFixed size={16} aria-hidden="true" />
                <span><strong>{item.name}</strong><small>{item.path || item.node.id}</small></span>
              </li>
            ))}
          </ul>
          {coverage && term && <div className="graph-node-search-caption">{coverage}</div>}
        </div>
      )}
    </div>
  );
}
