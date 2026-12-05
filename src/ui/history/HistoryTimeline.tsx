import { useMemo, useState } from 'react';
import { redactUrl } from '../../core/export/redact';
import type { ExchangeSummary } from '../../shared/model';
import { useI18n } from '../i18n';
import { formatDateTime, formatDuration, formatTime, getGapInfo } from '../lib/format';

const VISIBLE_LIMIT = 200;

export function timelineGroups(rows: readonly ExchangeSummary[]) {
  const groups: ExchangeSummary[][] = [];
  const chains = new Map<string, ExchangeSummary[]>();
  for (const row of [...rows].sort((a, b) => a.startedAt - b.startedAt
    || (a.redirectHop ?? 0) - (b.redirectHop ?? 0) || a.id.localeCompare(b.id))) {
    if (row.kind === 'capture-gap' || !row.recordingId || row.requestId === undefined) {
      groups.push([row]);
      continue;
    }
    const key = JSON.stringify([row.recordingId, row.tabId, row.source, row.sessionId, row.requestId]);
    const chain = chains.get(key);
    const previous = chain?.at(-1);
    if (chain && previous?.flags.includes('redirect') && row.redirectHop === (previous.redirectHop ?? -2) + 1) {
      chain.push(row);
    } else {
      const next = [row];
      groups.push(next);
      chains.set(key, next);
    }
  }
  return groups;
}

export function observedEnd(row: ExchangeSummary): number | undefined {
  if (row.kind === 'capture-gap') return row.gap?.to;
  return row.flags.includes('incomplete') ? undefined : row.endedAt;
}

export function HistoryTimeline({ rows, selectedId, onSelect, hasMore, loadingMore, onLoadMore }: {
  rows: readonly ExchangeSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(rows.length / VISIBLE_LIMIT) - 1);
  const current = Math.min(page, lastPage);
  const from = current * VISIBLE_LIMIT;
  const to = Math.min(rows.length, from + VISIBLE_LIMIT);
  const groups = useMemo(() => timelineGroups(rows.slice(from, to)), [rows, from, to]);
  if (!groups.length) return <p className="muted repeater-pad">{t('grid.empty')}</p>;

  const first = groups[0][0].startedAt;
  const last = Math.max(first + 1, ...groups.flatMap(group => group.map(row => Math.max(row.startedAt, observedEnd(row) ?? 0))));

  return (
    <section className="history-timeline" aria-label={t('timeline.title')}>
      <div className="repeater-section-head">
        <strong>{t('timeline.title')}</strong>
        <span className="muted">{t('timeline.loaded', { from: from + 1, to, total: rows.length })}</span>
        <button className="btn btn-sm" type="button" disabled={current === 0}
          onClick={() => setPage(current - 1)}>{t('timeline.newer')}</button>
        {current < lastPage
          ? <button className="btn btn-sm" type="button" onClick={() => setPage(current + 1)}>{t('timeline.older')}</button>
          : hasMore && <button className="btn btn-sm" type="button" onClick={onLoadMore} disabled={loadingMore}>
            {t('timeline.loadOlder')}
          </button>}
      </div>
      <div className="timeline-range mono"><span>{formatDateTime(first)}</span><span>{formatDateTime(last)}</span></div>
      <div className="muted repeater-pad">{t('timeline.clocks')}</div>
      {groups.map(group => (
        <div className="timeline-chain" key={group[0].id}>
          {group.length > 1 && <div className="timeline-chain-label">{t('timeline.chain', { count: group.length })}</div>}
          {group.map(row => {
            const isGap = row.kind === 'capture-gap';
            const end = observedEnd(row);
            const gap = isGap ? getGapInfo(row) : undefined;
            const left = 100 * (row.startedAt - first) / (last - first);
            const width = end === undefined ? 0 : 100 * Math.max(0, end - row.startedAt) / (last - first);
            const clock = isGap ? 'observer' : row.startedClock ?? 'unknown';
            const url = redactUrl(row.url).split(/[?#]/, 1)[0];
            return (
              <button key={row.id} type="button" className={`timeline-row ${isGap ? 'timeline-gap' : ''}`}
                aria-pressed={selectedId === row.id} onClick={() => onSelect(row.id)}>
                <span className="mono truncate">{gap ? t('timeline.gap') : `${row.method} ${url}`}</span>
                <span>{t('timeline.tab', { tab: row.tabId })} · {row.source === 'cdp' ? 'CDP' : 'webRequest'}</span>
                <span className="mono">{formatTime(row.startedAt)} · {t(`timeline.clock.${clock}`)}</span>
                <span className="mono">{end === undefined ? t('timeline.unfinished') : formatDuration(row.startedAt, end)}</span>
                <span className="timeline-track" aria-hidden="true">
                  <span style={{ insetInlineStart: `${left}%`, width: `${width}%` }} />
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </section>
  );
}
