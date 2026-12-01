import type { FormEvent } from 'react';
import type { CaptureSource, ExchangeFlag } from '../../shared/model';
import { formatBytes } from '../lib/format';
import type { SearchStats } from '../search/protocol';
import {
  ALL_FLAGS,
  ALL_MIME_CATEGORIES,
  ALL_STATUS_CLASSES,
  COMMON_METHODS,
  isFilterActive,
  type HistoryFilter,
  type MimeCategory,
  type StatusClass,
} from './filter';
import { FLAG_META } from './raw';

export interface FilterBarProps {
  filter: HistoryFilter;
  onChangeFilter: (next: HistoryFilter) => void;
  onResetFilter: () => void;
  searchText: string;
  searchRegex: boolean;
  searchRunning: boolean;
  searchError: string | null;
  searchStats: SearchStats | null;
  searchMatchCount: number | null;
  searchLoadedMatchCount?: number | null;
  onSearchTextChange: (value: string) => void;
  onSearchRegexChange: (value: boolean) => void;
  onSearchSubmit: () => void;
  onSearchCancel: () => void;
  onSearchClear: () => void;
}

function toggleItem<T>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter(x => x !== item) : [...list, item];
}

export function FilterBar(props: FilterBarProps) {
  const {
    filter,
    onChangeFilter,
    onResetFilter,
    searchText,
    searchRegex,
    searchRunning,
    searchError,
    searchStats,
    searchMatchCount,
    searchLoadedMatchCount,
    onSearchTextChange,
    onSearchRegexChange,
    onSearchSubmit,
    onSearchCancel,
    onSearchClear,
  } = props;

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    onSearchSubmit();
  };

  const active = isFilterActive(filter);

  return (
    <section className="filter-bar" aria-label="History filters and text search">
      <div className="filter-row filter-row-primary">
        <form className="search-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="input search-input"
            value={searchText}
            onChange={e => onSearchTextChange(e.target.value)}
            placeholder="Search URL, headers, bodies..."
            aria-label="Search text"
          />
          <label className="checkbox-inline" title="Interpret search query as a regular expression">
            <input
              type="checkbox"
              checked={searchRegex}
              onChange={e => onSearchRegexChange(e.target.checked)}
            />
            <span>Regex</span>
          </label>
          <button type="submit" className="btn btn-primary btn-sm" disabled={!searchText.trim()}>
            Search
          </button>
          {searchRunning && (
            <button type="button" className="btn btn-danger btn-sm" onClick={onSearchCancel}>
              Cancel
            </button>
          )}
          {(searchMatchCount !== null || searchError || searchText) && (
            <button type="button" className="btn btn-sm" onClick={onSearchClear}>
              Clear
            </button>
          )}
        </form>

        <div className="filter-inline-controls">
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={filter.inScopeOnly}
              onChange={e => onChangeFilter({ ...filter, inScopeOnly: e.target.checked })}
            />
            <span>In scope only</span>
          </label>
          <input
            type="text"
            className="input host-input"
            value={filter.hostContains}
            onChange={e => onChangeFilter({ ...filter, hostContains: e.target.value })}
            placeholder="Host contains..."
            aria-label="Filter by host"
          />
          {active && (
            <button type="button" className="btn btn-sm" onClick={onResetFilter}>
              Reset filters
            </button>
          )}
        </div>
      </div>

      {(searchRunning || searchStats || searchError || searchMatchCount !== null) && (
        <div className="search-status-row" role="status">
          {searchError && <span className="badge badge-danger">Search error: {searchError}</span>}
          {searchRunning && (
            <span className="badge badge-info">
              Searching{searchStats ? ` (${formatBytes(searchStats.scannedBytes)} scanned)` : '...'}
            </span>
          )}
          {searchMatchCount !== null && (!searchRunning || searchMatchCount > 0) && (
            <span className="badge badge-muted">
              {searchMatchCount} match{searchMatchCount === 1 ? '' : 'es'} ({searchLoadedMatchCount ?? 0} loaded)
              {!searchRunning && searchStats ? ` · ${formatBytes(searchStats.scannedBytes)} scanned` : ''}
            </span>
          )}
          {searchStats && searchStats.skippedBodies > 0 && (
            <span
              className="badge badge-warn"
              title="Bodies exceeding the per-body or total search byte limit were truncated or skipped."
            >
              {searchStats.skippedBodies} large bodies skipped
            </span>
          )}
          {searchStats && searchStats.truncated && searchStats.skippedBodies === 0 && (
            <span className="badge badge-warn">Search byte limit reached</span>
          )}
        </div>
      )}

      <div className="filter-row filter-row-facets">
        <div className="facet-group">
          <span className="facet-label">Method</span>
          {COMMON_METHODS.map(method => {
            const on = filter.methods.includes(method);
            return (
              <button
                key={method}
                type="button"
                className={`chip ${on ? 'chip-active' : ''}`}
                onClick={() => onChangeFilter({ ...filter, methods: toggleItem(filter.methods, method) })}
              >
                {method}
              </button>
            );
          })}
        </div>

        <div className="facet-group">
          <span className="facet-label">Status</span>
          {ALL_STATUS_CLASSES.map((status: StatusClass) => {
            const on = filter.statusClasses.includes(status);
            return (
              <button
                key={status}
                type="button"
                className={`chip chip-status-${status} ${on ? 'chip-active' : ''}`}
                onClick={() =>
                  onChangeFilter({ ...filter, statusClasses: toggleItem(filter.statusClasses, status) })
                }
              >
                {status}
              </button>
            );
          })}
        </div>

        <div className="facet-group">
          <span className="facet-label">MIME</span>
          {ALL_MIME_CATEGORIES.map((mime: MimeCategory) => {
            const on = filter.mimeCategories.includes(mime);
            return (
              <button
                key={mime}
                type="button"
                className={`chip ${on ? 'chip-active' : ''}`}
                onClick={() =>
                  onChangeFilter({ ...filter, mimeCategories: toggleItem(filter.mimeCategories, mime) })
                }
              >
                {mime}
              </button>
            );
          })}
        </div>

        <div className="facet-group">
          <span className="facet-label">Source</span>
          {(['cdp', 'webRequest'] as readonly CaptureSource[]).map(source => {
            const on = filter.sources.includes(source);
            return (
              <button
                key={source}
                type="button"
                className={`chip ${on ? 'chip-active' : ''}`}
                onClick={() => onChangeFilter({ ...filter, sources: toggleItem(filter.sources, source) })}
              >
                {source === 'cdp' ? 'CDP' : 'WR'}
              </button>
            );
          })}
        </div>

        <div className="facet-group">
          <span className="facet-label">Flags</span>
          {ALL_FLAGS.map((flag: ExchangeFlag) => {
            const on = filter.flags.includes(flag);
            const meta = FLAG_META[flag];
            return (
              <button
                key={flag}
                type="button"
                className={`chip ${on ? 'chip-active' : ''}`}
                title={meta.tooltip}
                onClick={() => onChangeFilter({ ...filter, flags: toggleItem(filter.flags, flag) })}
              >
                {meta.label}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
