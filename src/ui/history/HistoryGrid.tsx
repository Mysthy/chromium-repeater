import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import type { ExchangeSummary } from '../../shared/model';
import {
  formatBytes,
  formatDateTime,
  formatPathAndQuery,
  formatTime,
  getGapInfo,
  getWireStatus,
} from '../lib/format';
import { getMimeCategory, getStatusClass } from './filter';
import { bodyStateBadge, FLAG_META } from './raw';

export interface HistoryGridProps {
  rows: readonly ExchangeSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}

const ROW_HEIGHT = 27;

export function HistoryGrid(props: HistoryGridProps) {
  const { rows, selectedId, onSelect, hasMore, loadingMore, onLoadMore } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 16,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const lastVirtualIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1;

  useEffect(() => {
    if (hasMore && !loadingMore && lastVirtualIndex >= 0 && lastVirtualIndex >= rows.length - 25) {
      onLoadMore();
    }
  }, [hasMore, loadingMore, lastVirtualIndex, rows.length, onLoadMore]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return;
    const currentIndex = selectedId ? rows.findIndex(r => r.id === selectedId) : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = currentIndex < 0 ? 0 : Math.min(rows.length - 1, currentIndex + 1);
      onSelect(rows[next].id);
      virtualizer.scrollToIndex(next, { align: 'auto' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = currentIndex < 0 ? rows.length - 1 : Math.max(0, currentIndex - 1);
      onSelect(rows[next].id);
      virtualizer.scrollToIndex(next, { align: 'auto' });
    } else if (e.key === 'Home') {
      e.preventDefault();
      onSelect(rows[0].id);
      virtualizer.scrollToIndex(0, { align: 'start' });
    } else if (e.key === 'End') {
      e.preventDefault();
      const last = rows.length - 1;
      onSelect(rows[last].id);
      virtualizer.scrollToIndex(last, { align: 'end' });
    }
  };

  return (
    <div className="history-grid-wrapper">
      <div className="history-grid-header" role="row">
        <span className="col-num">#</span>
        <span className="col-time">Time</span>
        <span className="col-tab">Tab</span>
        <span className="col-method">Method</span>
        <span className="col-host">Host</span>
        <span className="col-path">Path + Query</span>
        <span className="col-status">Status</span>
        <span className="col-mime">MIME</span>
        <span className="col-size">Size</span>
        <span className="col-source">Src</span>
        <span className="col-flags">Flags</span>
        <span className="col-body">Body</span>
      </div>

      <div
        ref={scrollRef}
        className="history-grid-body"
        tabIndex={0}
        role="grid"
        aria-label="HTTP History"
        onKeyDown={handleKeyDown}
      >
        {rows.length === 0 ? (
          <div className="empty-state">
            No HTTP exchanges match the current view. Start recording from the extension popup or adjust filters.
          </div>
        ) : (
          <div
            className="history-grid-spacer"
            style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
          >
            {virtualItems.map(virtualRow => {
              const row = rows[virtualRow.index];
              const isSelected = row.id === selectedId;
              const style = {
                position: 'absolute' as const,
                top: 0,
                left: 0,
                width: '100%',
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              };

              if (row.kind === 'capture-gap') {
                const gap = getGapInfo(row);
                const fromLabel = formatTime(gap.from);
                const toLabel = gap.to !== undefined ? formatTime(gap.to) : 'ongoing';
                return (
                  <div
                    key={row.id}
                    role="row"
                    aria-selected={isSelected}
                    className={`history-row history-row-gap ${isSelected ? 'is-selected' : ''}`}
                    style={style}
                    onClick={() => onSelect(row.id)}
                    title={`Capture gap on tab ${row.tabId} (${row.source}): ${gap.reason} (${formatDateTime(gap.from)} - ${formatDateTime(gap.to)})`}
                  >
                    <span className="gap-band-label">
                      Capture gap: {gap.reason} {fromLabel}-{toLabel}
                    </span>
                    <span className="gap-band-meta">
                      tab {row.tabId} · {row.source === 'cdp' ? 'CDP' : 'WR'}
                    </span>
                  </div>
                );
              }

              const statusClass = getStatusClass(row);
              const wireStatus = getWireStatus(row);
              const hasNotModified = row.flags.includes('not-modified');
              const mimeShort = row.mimeType
                ? row.mimeType.split(';', 1)[0].trim()
                : getMimeCategory(row.mimeType);
              const pathQuery = formatPathAndQuery(row.url);

              return (
                <div
                  key={row.id}
                  role="row"
                  aria-selected={isSelected}
                  className={`history-row ${isSelected ? 'is-selected' : ''} ${row.inScope ? '' : 'is-out-of-scope'}`}
                  style={style}
                  onClick={() => onSelect(row.id)}
                >
                  <span className="col-num mono">{virtualRow.index + 1}</span>
                  <span className="col-time mono" title={formatDateTime(row.startedAt)}>
                    {formatTime(row.startedAt)}
                  </span>
                  <span className="col-tab mono">{row.tabId}</span>
                  <span className={`col-method mono method-${row.method.toLowerCase()}`}>
                    {row.method}
                  </span>
                  <span className="col-host mono truncate" title={row.host}>
                    {row.host}
                  </span>
                  <span className="col-path mono truncate" title={row.url}>
                    {pathQuery}
                  </span>
                  <span
                    className={`col-status mono status-${statusClass}`}
                    title={row.error || (hasNotModified ? `Wire status ${wireStatus ?? 304} Not Modified` : undefined)}
                  >
                    {statusClass === 'failed' ? (
                      'ERR'
                    ) : row.status !== undefined ? (
                      <>
                        <span>{row.status}</span>
                        {hasNotModified && (
                          <span className="wire-304-marker" title={`Wire status ${wireStatus ?? 304}`}>
                            {wireStatus ?? 304}
                          </span>
                        )}
                      </>
                    ) : (
                      '—'
                    )}
                  </span>
                  <span className="col-mime mono truncate" title={row.mimeType || 'unknown'}>
                    {mimeShort}
                  </span>
                  <span className="col-size mono">{formatBytes(row.responseSize)}</span>
                  <span className={`col-source mono src-${row.source}`}>
                    {row.source === 'cdp' ? 'CDP' : 'WR'}
                  </span>
                  <span className="col-flags">
                    {row.flags.map(flag => {
                      const meta = FLAG_META[flag];
                      return (
                        <span
                          key={flag}
                          className={`flag-pill flag-${flag}`}
                          title={meta.tooltip}
                          aria-label={meta.tooltip}
                        >
                          {meta.icon}
                        </span>
                      );
                    })}
                  </span>
                  <span
                    className={`col-body mono body-state-${row.responseBodyState}`}
                    title={row.responseBodyState}
                  >
                    {bodyStateBadge(row.responseBodyState)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {(hasMore || loadingMore) && (
        <div className="history-grid-footer">
          {loadingMore ? (
            <span className="muted">Loading older exchanges...</span>
          ) : (
            <button type="button" className="btn btn-sm" onClick={onLoadMore}>
              Load older exchanges
            </button>
          )}
        </div>
      )}
    </div>
  );
}
