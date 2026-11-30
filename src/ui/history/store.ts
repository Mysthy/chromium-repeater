import type { ExchangeSummary } from '../../shared/model';

export const MAX_IN_MEMORY_SUMMARIES = 50_000;

export function compareSummaryDesc(a: ExchangeSummary, b: ExchangeSummary): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export function upsertSummary(
  list: readonly ExchangeSummary[],
  summary: ExchangeSummary,
  cap: number = MAX_IN_MEMORY_SUMMARIES,
): ExchangeSummary[] {
  const existingIdx = list.findIndex(item => item.id === summary.id);
  if (existingIdx >= 0) {
    const prev = list[existingIdx];
    if (prev.startedAt === summary.startedAt) {
      const next = list.slice();
      next[existingIdx] = summary;
      return next;
    }
    const without = list.slice(0, existingIdx).concat(list.slice(existingIdx + 1));
    return insertSorted(without, summary, cap);
  }
  return insertSorted(list, summary, cap);
}

function insertSorted(
  list: readonly ExchangeSummary[],
  summary: ExchangeSummary,
  cap: number,
): ExchangeSummary[] {
  if (cap <= 0) return [];
  if (list.length === 0) return [summary];

  // Fast path: live events are almost always newest.
  if (compareSummaryDesc(summary, list[0]) <= 0) {
    const next = [summary, ...list];
    return next.length > cap ? next.slice(0, cap) : next;
  }

  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareSummaryDesc(list[mid], summary) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  if (lo >= cap) return list.slice(0, cap);
  const next = list.slice();
  next.splice(lo, 0, summary);
  return next.length > cap ? next.slice(0, cap) : next;
}

export function mergePage(
  existing: readonly ExchangeSummary[],
  page: readonly ExchangeSummary[],
  cap: number = MAX_IN_MEMORY_SUMMARIES,
): ExchangeSummary[] {
  if (page.length === 0) return existing.slice(0, cap);
  const byId = new Map<string, ExchangeSummary>();
  for (const item of page) {
    byId.set(item.id, item);
  }
  // Existing (potentially live-updated) entries take precedence over older paged snapshots.
  for (const item of existing) {
    byId.set(item.id, item);
  }
  const merged = Array.from(byId.values()).sort(compareSummaryDesc);
  return merged.length > cap ? merged.slice(0, cap) : merged;
}

export function removeSummaries(
  list: readonly ExchangeSummary[],
  ids: readonly string[],
): ExchangeSummary[] {
  if (ids.length === 0 || list.length === 0) return list.slice();
  const toRemove = new Set(ids);
  return list.filter(item => !toRemove.has(item.id));
}
