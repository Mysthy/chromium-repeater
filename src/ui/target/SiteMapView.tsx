import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildSiteMap, collectEndpoints, type SiteNode } from '../../core/sitemap/tree';
import { listAllExchangeSummaries } from '../../shared/db';
import { useI18n } from '../i18n';
import '../styles/target.css';

const MAX_ROWS = 1000;

function findNode(nodes: readonly SiteNode[], id: string): SiteNode | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    const hit = findNode(node.children, id);
    if (hit) return hit;
  }
  return null;
}

function collectIds(nodes: readonly SiteNode[], into: Set<string>): Set<string> {
  for (const node of nodes) { into.add(node.id); collectIds(node.children, into); }
  return into;
}

interface RowProps {
  node: SiteNode;
  depth: number;
  expanded: Set<string>;
  selectedId: string | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
}

function TreeRow({ node, depth, expanded, selectedId, onToggle, onSelect }: RowProps) {
  const isOpen = expanded.has(node.id);
  const hasChildren = node.children.length > 0;
  return (
    <>
      <div
        className={`sitemap-row ${selectedId === node.id ? 'is-selected' : ''}`}
        style={{ paddingLeft: 6 + depth * 14 }}
        onClick={() => onSelect(node.id)}
        role="treeitem"
        aria-expanded={hasChildren ? isOpen : undefined}
      >
        {hasChildren ? (
          <button
            type="button"
            className="sitemap-caret"
            aria-hidden="true"
            tabIndex={-1}
            onClick={e => { e.stopPropagation(); onToggle(node.id); }}
          >
            {isOpen ? '▾' : '▸'}
          </button>
        ) : <span className="sitemap-caret sitemap-caret-leaf" />}
        <span className={`sitemap-name mono ${node.kind === 'host' ? 'sitemap-host' : ''} truncate`}>{node.name}</span>
        {node.anyInScope && <span className="sitemap-scope-dot" title="scope" />}
        <span className="sitemap-count mono">{node.subtreeCount}</span>
      </div>
      {isOpen && node.children.map(child => (
        <TreeRow key={child.id} node={child} depth={depth + 1} expanded={expanded}
          selectedId={selectedId} onToggle={onToggle} onSelect={onSelect} />
      ))}
    </>
  );
}

export function SiteMapView() {
  const { t } = useI18n();
  const [summaries, setSummaries] = useState<{ host: string; url: string; method: string; status?: number; inScope?: boolean }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [inScopeOnly, setInScopeOnly] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    listAllExchangeSummaries().then(rows => {
      setSummaries(rows.map(r => ({ host: r.host, url: r.url, method: r.method, status: r.status, inScope: r.inScope })));
      setLoading(false);
    }).catch(e => { setError(e instanceof Error ? e.message : String(e)); setLoading(false); });
  }, []);

  useEffect(load, [load]);

  const forest = useMemo(() => {
    const rows = inScopeOnly ? summaries.filter(r => r.inScope) : summaries;
    const tree = buildSiteMap(rows);
    return tree;
  }, [summaries, inScopeOnly]);

  // Default: host roots expanded, everything deeper collapsed, whenever the forest is rebuilt.
  useEffect(() => {
    setExpanded(new Set(forest.map(n => n.id)));
  }, [forest]);

  const selected = useMemo(() => (selectedId ? findNode(forest, selectedId) : null), [forest, selectedId]);
  const endpoints = useMemo(() => (selected ? collectEndpoints(selected).slice(0, MAX_ROWS) : []), [selected]);

  const toggle = (id: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const expandAll = () => setExpanded(collectIds(forest, new Set()));
  const collapseAll = () => setExpanded(new Set());

  const total = summaries.length;

  return (
    <div className="sitemap-layout">
      <aside className="sitemap-tree-pane">
        <header className="sitemap-head">
          <span className="sitemap-title">{t('target.title')}</span>
          <span className="sitemap-spacer" />
          <button type="button" className="btn btn-xs" onClick={expandAll} disabled={forest.length === 0}>{t('target.expandAll')}</button>
          <button type="button" className="btn btn-xs" onClick={collapseAll} disabled={forest.length === 0}>{t('target.collapseAll')}</button>
          <button type="button" className="btn btn-xs btn-primary" onClick={load} disabled={loading}>
            {loading ? t('target.refreshing') : t('target.refresh')}
          </button>
        </header>
        <div className="sitemap-subhead">
          <label className="sitemap-check">
            <input type="checkbox" checked={inScopeOnly} onChange={e => setInScopeOnly(e.target.checked)} />
            {t('target.inScopeOnly')}
          </label>
          <span className="sitemap-total mono">{t('target.total', { count: total, hosts: forest.length })}</span>
        </div>
        <div className="sitemap-tree" role="tree">
          {error
            ? <p className="sitemap-error" role="alert">{t('target.loadError', { error })}</p>
            : forest.length === 0 && !loading
              ? <p className="empty-note sitemap-empty">{t('target.empty')}</p>
              : forest.map(node => (
                  <TreeRow key={node.id} node={node} depth={0} expanded={expanded}
                    selectedId={selectedId} onToggle={toggle} onSelect={setSelectedId} />
                ))}
        </div>
      </aside>

      <main className="sitemap-detail">
        {selected ? (
          <>
            <header className="sitemap-detail-head">
              <span className="mono truncate">{selected.id}</span>
              <span className="sitemap-detail-meta">
                {t('target.node.requests', { count: selected.subtreeCount })}
                {selected.methods.length > 0 && ` · ${t('target.node.methods', { methods: selected.methods.join(', ') })}`}
                {selected.statuses.length > 0 && ` · ${t('target.node.statuses', { statuses: selected.statuses.join(', ') })}`}
              </span>
            </header>
            <div className="sitemap-table-wrap">
              <table className="sitemap-table">
                <thead>
                  <tr>
                    <th className="sitemap-th-method">{t('target.col.method')}</th>
                    <th>{t('target.col.url')}</th>
                    <th className="sitemap-th-status">{t('target.col.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {endpoints.map((ep, i) => (
                    <tr key={i}>
                      <td className="mono">{ep.method}</td>
                      <td className="mono sitemap-td-url" title={ep.url}>{ep.url}</td>
                      <td className="mono">{ep.status ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="empty-note sitemap-select-hint">{t('target.selectHint')}</p>
        )}
      </main>
    </div>
  );
}
