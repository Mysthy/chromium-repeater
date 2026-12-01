import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ExchangeSummary } from '../../shared/model';
import { useI18n } from '../i18n';
import { localizeFlagMeta } from '../i18n/historyHelpers';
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
  filterKey?: string;
  freshIds?: ReadonlySet<string>;
  followNewest?: boolean;
  unseenNewCount?: number;
  onJumpNewest?: () => void;
}

const ROW_HEIGHT = 27;
const MAX_CONSECUTIVE_AUTO_LOADS = 3;

export function HistoryGrid(props: HistoryGridProps) {
  const {
    rows,
    selectedId,
    onSelect,
    hasMore,
    loadingMore,
    onLoadMore,
    filterKey = '',
    freshIds,
    followNewest = false,
    unseenNewCount = 0,
    onJumpNewest,
  } = props;
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevRowsRef = useRef<readonly ExchangeSummary[]>(rows);
  const prevFilterKeyRef = useRef<string>(filterKey);

  const autoLoadCountRef = useRef(0);
  const lastAutoLoadScrollTopRef = useRef(0);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const [autoLoadPaused, setAutoLoadPaused] = useState(false);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 16,
  });

  // Reset auto-load cap whenever filters change so the user gets fresh automatic paging on the new view.
  useEffect(() => {
    autoLoadCountRef.current = 0;
    lastAutoLoadScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    setAutoLoadPaused(false);
  }, [filterKey]);

  // Keep scroll anchored when new rows prepend at the top while scrolled down.
  useLayoutEffect(() => {
    const prevRows = prevRowsRef.current;
    const prevFilter = prevFilterKeyRef.current;
    prevRowsRef.current = rows;
    prevFilterKeyRef.current = filterKey;

    if (prevFilter !== filterKey) return;
    const scrollEl = scrollRef.current;
    if (!scrollEl || prevRows.length === 0 || rows.length === 0) {
      return;
    }
    // Fast path: head row did not change (no prepend at top).
    if (rows[0].id === prevRows[0].id) {
      return;
    }

    if (followNewest) {
      scrollEl.scrollTop = 0;
      lastAutoLoadScrollTopRef.current = 0;
      return;
    }
    if (scrollEl.scrollTop <= 0) return;

    const oldAnchorIdx = Math.min(prevRows.length - 1, Math.floor(scrollEl.scrollTop / ROW_HEIGHT));
    const anchorId = prevRows[oldAnchorIdx]?.id;
    if (!anchorId) return;

    const newAnchorIdx = rows.findIndex(r => r.id === anchorId);
    if (newAnchorIdx > oldAnchorIdx) {
      const deltaPx = (newAnchorIdx - oldAnchorIdx) * ROW_HEIGHT;
      scrollEl.scrollTop += deltaPx;
      lastAutoLoadScrollTopRef.current += deltaPx;
    }
  }, [rows, filterKey]);

  const virtualItems = virtualizer.getVirtualItems();
  const lastVirtualIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1;

  useEffect(() => {
    if (!hasMore || loadingMore || lastVirtualIndex < 0 || lastVirtualIndex < rows.length - 25) {
      return;
    }
    // Cap consecutive auto-loads without downward scrolling so restrictive filters do not auto-page the entire DB.
    if (autoLoadCountRef.current >= MAX_CONSECUTIVE_AUTO_LOADS) {
      setAutoLoadPaused(true);
      return;
    }
    autoLoadCountRef.current += 1;
    lastAutoLoadScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    onLoadMoreRef.current();
  }, [hasMore, loadingMore, lastVirtualIndex, rows.length]);

  const handleScroll = () => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    if (scrollEl.scrollTop > lastAutoLoadScrollTopRef.current + ROW_HEIGHT * 4) {
      autoLoadCountRef.current = 0;
      lastAutoLoadScrollTopRef.current = scrollEl.scrollTop;
      if (autoLoadPaused) {
        setAutoLoadPaused(false);
      }
    }
  };

  const handleManualLoadMore = () => {
    autoLoadCountRef.current = 0;
    lastAutoLoadScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    setAutoLoadPaused(false);
    onLoadMore();
  };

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
        <span className="col-time">{t('grid.col.time')}</span>
        <span className="col-tab">{t('grid.col.tab')}</span>
        <span className="col-method">{t('grid.col.method')}</span>
        <span className="col-host">{t('grid.col.host')}</span>
        <span className="col-path">{t('grid.col.path')}</span>
        <span className="col-status">{t('grid.col.status')}</span>
        <span className="col-mime">{t('grid.col.mime')}</span>
        <span className="col-size">{t('grid.col.size')}</span>
        <span className="col-source">{t('grid.col.src')}</span>
        <span className="col-flags">{t('grid.col.flags')}</span>
        <span className="col-body">{t('grid.col.body')}</span>
      </div>

      <div
        ref={scrollRef}
        className="history-grid-body"
        tabIndex={0}
        role="grid"
        aria-label={t('grid.aria')}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
      >
        {unseenNewCount > 0 && onJumpNewest && (
          <div className="grid-jump-newest-wrap">
            <button
              type="button"
              className="btn btn-xs btn-primary grid-jump-newest"
              onClick={() => {
                if (scrollRef.current) scrollRef.current.scrollTop = 0;
                onJumpNewest();
              }}
            >
              {t('history.live.jumpNewest', { count: unseenNewCount })}
            </button>
          </div>
        )}
        {rows.length === 0 ? (
          <div className="empty-state">
            {t('grid.empty')}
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
                const fromShort = formatTime(gap.from);
                const toShort = gap.to !== undefined ? formatTime(gap.to) : t('grid.gapOngoing');
                const bandLabel = t('grid.gapBand', { reason: gap.reason, from: fromShort, to: toShort });
                const fromDt = formatDateTime(gap.from);
                const toDt = gap.to !== undefined ? formatDateTime(gap.to) : t('grid.gapOngoing');
                const rangeTitle = `${fromDt} - ${toDt}`;
                return (
                  <div
                    key={row.id}
                    role="row"
                    aria-selected={isSelected}
                    className={`history-row history-row-gap ${isSelected ? 'is-selected' : ''}`}
                    style={style}
                    onClick={() => onSelect(row.id)}
                    title={t('grid.gapTitle', { tabId: row.tabId, source: row.source, reason: gap.reason, range: rangeTitle })}
                  >
                    <span className="gap-band-label">{bandLabel}</span>
                    <span className="gap-band-meta">
                      {t('grid.gapTabMeta', { tabId: row.tabId, source: row.source === 'cdp' ? 'CDP' : 'WR' })}
                    </span>
                  </div>
                );
              }

              const statusClass = getStatusClass(row);
              const wireStatus = getWireStatus(row);
              const hasNotModified = row.flags.includes('not-modified');
              const showWireMarker = hasNotModified || (wireStatus !== undefined && wireStatus !== row.status);
              const mimeShort = row.mimeType
                ? row.mimeType.split(';', 1)[0].trim()
                : getMimeCategory(row.mimeType);
              const pathQuery = formatPathAndQuery(row.url);

              return (
                <div
                  key={row.id}
                  role="row"
                  aria-selected={isSelected}
                  className={`history-row ${virtualRow.index % 2 === 1 ? 'is-alt' : ''} ${isSelected ? 'is-selected' : ''} ${row.inScope ? '' : 'is-out-of-scope'} ${freshIds?.has(row.id) ? 'is-fresh' : ''}`}
                  style={style}
                  onClick={() => onSelect(row.id)}
                >
                  <span className="col-num mono">{virtualRow.index + 1}</span>
                  <span className="col-time mono" title={formatDateTime(row.startedAt)}>
                    {formatTime(row.startedAt)}
                  </span>
                  <span className="col-tab mono">{row.tabId}</span>
                  <span className="col-method mono">
                    <span className={`method-pill method-${row.method.toLowerCase()}`}>{row.method}</span>
                  </span>
                  <span className="col-host mono truncate" title={row.host}>
                    {row.host}
                  </span>
                  <span className="col-path mono truncate" title={row.url}>
                    {pathQuery}
                  </span>
                  <span
                    className={`col-status mono status-${statusClass}`}
                    title={row.error || (showWireMarker ? t('grid.wireStatus', { status: wireStatus ?? 304 }) : undefined)}
                  >
                    {statusClass === 'failed' ? (
                      'ERR'
                    ) : row.status !== undefined ? (
                      <>
                        <span>{row.status}</span>
                        {showWireMarker && (
                          <span className="wire-304-marker" title={t('grid.wireStatus', { status: wireStatus ?? 304 })}>
                            {wireStatus ?? 304}
                          </span>
                        )}
                      </>
                    ) : (
                      '—'
                    )}
                  </span>
                  <span className="col-mime mono truncate" title={row.mimeType || t('common.unknown')}>
                    {mimeShort}
                  </span>
                  <span className="col-size mono">{formatBytes(row.responseSize)}</span>
                  <span className={`col-source mono src-${row.source}`}>
                    {row.source === 'cdp' ? 'CDP' : 'WR'}
                  </span>
                  <span className="col-flags">
                    {row.flags.map(flag => {
                      const meta = FLAG_META[flag];
                      if (!meta) return null;
                      const tip = localizeFlagMeta(flag, t).tooltip;
                      return (
                        <span
                          key={flag}
                          className={`flag-pill flag-${flag}`}
                          title={tip}
                          aria-label={tip}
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
            <span className="muted">{t('grid.loadingOlder')}</span>
          ) : (
            <>
              {autoLoadPaused && (
                <span className="muted">{t('grid.autoLoadPaused')}</span>
              )}
              <button type="button" className="btn btn-sm" onClick={handleManualLoadMore}>
                {t('grid.loadOlder')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
