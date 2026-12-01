import type { Exchange, ExchangeSummary } from '../../shared/model';

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const formatted = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return `${formatted} ${units[unitIndex]}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function formatTime(ts: number): string {
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function formatDateTime(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatTime(ts)}`;
}

export function formatDuration(startMs: number, endMs: number | undefined): string {
  if (endMs === undefined || !Number.isFinite(endMs) || !Number.isFinite(startMs)) return 'active';
  const delta = Math.max(0, endMs - startMs);
  if (delta < 1000) return `${Math.round(delta)} ms`;
  const seconds = delta / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return `${mins}m ${remSec}s`;
}

export function formatPathAndQuery(rawUrl: string): string {
  if (!rawUrl) return '/';
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname || '/'}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}

export function getWireStatus(row: ExchangeSummary | Exchange): number | undefined {
  return typeof row.wireStatus === 'number' && Number.isFinite(row.wireStatus)
    ? row.wireStatus
    : undefined;
}

export interface GapInfo {
  reason: string;
  from: number;
  to?: number;
}

export function getGapInfo(row: ExchangeSummary | Exchange): GapInfo {
  if (row.gap) {
    return {
      reason: row.gap.reason.trim() || row.error || 'capture interrupted',
      from: Number.isFinite(row.gap.from) ? row.gap.from : row.startedAt,
      to: row.gap.to !== undefined && Number.isFinite(row.gap.to) ? row.gap.to : undefined,
    };
  }
  return {
    reason: row.error || row.url || 'capture interrupted',
    from: row.startedAt,
    to: undefined,
  };
}

export function formatGapBandLabel(row: ExchangeSummary | Exchange): string {
  const gap = getGapInfo(row);
  const fromLabel = formatTime(gap.from);
  const toLabel = gap.to !== undefined ? formatTime(gap.to) : 'ongoing';
  return `Capture gap: ${gap.reason} ${fromLabel}-${toLabel}`;
}

export function formatGapRangeDateTime(gap: GapInfo): string {
  const fromLabel = formatDateTime(gap.from);
  const toLabel = gap.to !== undefined ? formatDateTime(gap.to) : 'ongoing';
  return `${fromLabel} - ${toLabel}`;
}
