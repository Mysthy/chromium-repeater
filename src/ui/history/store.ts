import type { ExchangeSummary } from '../../shared/model';

export const MAX_IN_MEMORY_SUMMARIES = 50_000;
/** Upper bound for remembered removed ids; oldest tombstones are pruned first. */
export const MAX_TOMBSTONES = 20_000;

export interface HistoryCursor {
  startedAt: number;
  id: string;
}

export interface HistoryStoreState {
  items: ExchangeSummary[];
  indexById: Map<string, number>;
  oldestPaged: HistoryCursor | null;
  hasMore: boolean;
  /** Hard generation: bumped only by 'cleared'. In-flight pages from an older generation are dropped. */
  generation: number;
  /** Monotonic counter bumped by every exchanges-removed event. */
  removalSeq: number;
  /** Ids removed (id -> removalSeq at removal time), used to filter pages requested before the removal. */
  tombstones: Map<string, number>;
}

export type HistoryPortBatchEvent =
  | { type: 'exchange'; summary: ExchangeSummary }
  | { type: 'exchanges-removed'; ids: readonly string[] }
  | { type: 'cleared' };

export function cursorOf(summary: Pick<ExchangeSummary, 'startedAt' | 'id'>): HistoryCursor {
  return { startedAt: summary.startedAt, id: summary.id };
}

export function createHistoryStoreState(): HistoryStoreState {
  return {
    items: [],
    indexById: new Map(),
    oldestPaged: null,
    hasMore: true,
    generation: 0,
    removalSeq: 0,
    tombstones: new Map(),
  };
}

/** Drops rows removed after the page request started (removalSeq > sinceRemovalSeq). */
function filterRemoved(
  state: HistoryStoreState,
  page: readonly ExchangeSummary[],
  sinceRemovalSeq: number | undefined,
): readonly ExchangeSummary[] {
  if (sinceRemovalSeq === undefined || state.tombstones.size === 0 || page.length === 0) return page;
  let any = false;
  for (const row of page) {
    const seq = state.tombstones.get(row.id);
    if (seq !== undefined && seq > sinceRemovalSeq) {
      any = true;
      break;
    }
  }
  if (!any) return page;
  return page.filter(row => {
    const seq = state.tombstones.get(row.id);
    return seq === undefined || seq <= sinceRemovalSeq;
  });
}

export function compareSummaryDesc(a: HistoryCursor, b: HistoryCursor): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export function buildIndexById(items: readonly ExchangeSummary[]): Map<string, number> {
  const index = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    index.set(items[i].id, i);
  }
  return index;
}

function mergeSortedDesc(
  a: readonly ExchangeSummary[],
  b: readonly ExchangeSummary[],
  cap: number,
): { items: ExchangeSummary[]; indexById: Map<string, number> } {
  const limit = Math.min(cap, a.length + b.length);
  const items: ExchangeSummary[] = [];
  const indexById = new Map<string, number>();
  let i = 0;
  let j = 0;

  while (items.length < limit && i < a.length && j < b.length) {
    const next = compareSummaryDesc(a[i], b[j]) <= 0 ? a[i++] : b[j++];
    indexById.set(next.id, items.length);
    items.push(next);
  }
  while (items.length < limit && i < a.length) {
    const next = a[i++];
    indexById.set(next.id, items.length);
    items.push(next);
  }
  while (items.length < limit && j < b.length) {
    const next = b[j++];
    indexById.set(next.id, items.length);
    items.push(next);
  }

  return { items, indexById };
}

export function applyLiveBatch(
  state: HistoryStoreState,
  incoming: readonly ExchangeSummary[],
  cap: number = MAX_IN_MEMORY_SUMMARIES,
): HistoryStoreState {
  if (cap <= 0) {
    return state.items.length === 0 ? state : { ...state, items: [], indexById: new Map() };
  }
  if (incoming.length === 0) return state;

  // Deduplicate repeated updates for the same ID within a single batch (last write wins).
  const latestById = new Map<string, ExchangeSummary>();
  for (const summary of incoming) {
    latestById.set(summary.id, summary);
  }

  const inPlaceUpdates: Array<[number, ExchangeSummary]> = [];
  let removedIndices: Set<number> | null = null;
  const toInsert: ExchangeSummary[] = [];

  for (const summary of latestById.values()) {
    const existingIdx = state.indexById.get(summary.id);
    if (existingIdx !== undefined) {
      const prev = state.items[existingIdx];
      if (prev && prev.startedAt === summary.startedAt) {
        inPlaceUpdates.push([existingIdx, summary]);
      } else {
        if (!removedIndices) removedIndices = new Set<number>();
        removedIndices.add(existingIdx);
        toInsert.push(summary);
      }
      continue;
    }

    // Prevent paging holes: ignore unknown upserts strictly older than the paged DB cursor while more pages exist.
    if (state.hasMore && state.oldestPaged !== null && compareSummaryDesc(summary, state.oldestPaged) > 0) {
      continue;
    }

    toInsert.push(summary);
  }

  if (inPlaceUpdates.length === 0 && toInsert.length === 0) {
    return state;
  }

  // Fast path: in-place updates only — single shallow copy, no re-sort or index rebuild.
  if (toInsert.length === 0 && !removedIndices) {
    const nextItems = state.items.slice();
    for (const [idx, summary] of inPlaceUpdates) {
      nextItems[idx] = summary;
    }
    return { ...state, items: nextItems };
  }

  let baseItems: ExchangeSummary[];
  if (removedIndices) {
    const updateMap = inPlaceUpdates.length > 0 ? new Map(inPlaceUpdates) : null;
    baseItems = [];
    for (let i = 0; i < state.items.length; i++) {
      if (removedIndices.has(i)) continue;
      baseItems.push(updateMap?.get(i) ?? state.items[i]);
    }
  } else {
    baseItems = state.items.slice();
    for (const [idx, summary] of inPlaceUpdates) {
      baseItems[idx] = summary;
    }
  }

  toInsert.sort(compareSummaryDesc);
  const { items, indexById } = mergeSortedDesc(toInsert, baseItems, cap);
  if (toInsert.length + baseItems.length > cap && items.length > 0) {
    // Trimmed to the in-memory cap: older rows are intentionally not held, so stop paging
    // and keep the DB cursor aligned with the oldest row we still hold.
    return { ...state, items, indexById, hasMore: false, oldestPaged: cursorOf(items[items.length - 1]) };
  }
  return { ...state, items, indexById };
}

export function applyHeadPage(
  state: HistoryStoreState,
  page: readonly ExchangeSummary[],
  opts: {
    expectedGeneration?: number;
    /** removalSeq captured when the request started; rows removed since are filtered out of the page. */
    sinceRemovalSeq?: number;
    pageLimit: number;
    cap?: number;
    preferPage?: boolean;
    preserveExistingIds?: ReadonlySet<string>;
  },
): HistoryStoreState {
  if (opts.expectedGeneration !== undefined && state.generation !== opts.expectedGeneration) {
    return state;
  }
  const cap = opts.cap ?? MAX_IN_MEMORY_SUMMARIES;
  const rawPage = page.slice().sort(compareSummaryDesc);
  // Cursor and hasMore reflect the DB window actually read, so compute them before filtering tombstones.
  const pageOldest = rawPage.length > 0 ? cursorOf(rawPage[rawPage.length - 1]) : null;
  const sortedPage = filterRemoved(state, rawPage, opts.sinceRemovalSeq);

  // If a reconnect head resync returned a full page whose oldest row is still strictly newer than our
  // previous head, >pageLimit rows were captured while disconnected; reset to the fresh head window to avoid a gap.
  const disjointReconnectHead = Boolean(
    opts.preferPage
    && state.oldestPaged !== null
    && state.items.length > 0
    && rawPage.length >= opts.pageLimit
    && pageOldest !== null
    && compareSummaryDesc(pageOldest, state.items[0]) < 0,
  );

  const byId = new Map<string, ExchangeSummary>();
  if (disjointReconnectHead) {
    for (const item of sortedPage) {
      byId.set(item.id, item);
    }
    if (opts.preserveExistingIds && opts.preserveExistingIds.size > 0) {
      for (const item of state.items) {
        if (opts.preserveExistingIds.has(item.id)) {
          byId.set(item.id, item);
        }
      }
    }
  } else if (opts.preferPage) {
    for (const item of state.items) {
      byId.set(item.id, item);
    }
    for (const item of sortedPage) {
      if (!opts.preserveExistingIds?.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  } else {
    for (const item of sortedPage) {
      byId.set(item.id, item);
    }
    for (const item of state.items) {
      byId.set(item.id, item);
    }
  }

  const mergedAll = Array.from(byId.values()).sort(compareSummaryDesc);
  const items = mergedAll.length > cap ? mergedAll.slice(0, cap) : mergedAll;
  const indexById = buildIndexById(items);

  let oldestPaged: HistoryCursor | null;
  let hasMore: boolean;

  if (state.oldestPaged === null || disjointReconnectHead) {
    oldestPaged = pageOldest;
    hasMore = rawPage.length >= opts.pageLimit && items.length < cap;
  } else {
    oldestPaged = pageOldest !== null && compareSummaryDesc(pageOldest, state.oldestPaged) > 0
      ? pageOldest
      : state.oldestPaged;
    hasMore = state.hasMore && items.length < cap;
  }

  return { ...state, items, indexById, oldestPaged, hasMore };
}

export function applyOlderPage(
  state: HistoryStoreState,
  page: readonly ExchangeSummary[],
  opts: {
    expectedGeneration: number;
    /** removalSeq captured when the request started; rows removed since are filtered out of the page. */
    sinceRemovalSeq?: number;
    pageLimit: number;
    cap?: number;
  },
): HistoryStoreState {
  // Drop stale loadMore results after cleared only; removals are handled by filtering tombstones.
  if (state.generation !== opts.expectedGeneration) {
    return state;
  }
  const cap = opts.cap ?? MAX_IN_MEMORY_SUMMARIES;
  if (page.length === 0) {
    return { ...state, hasMore: false };
  }

  const rawPage = page.slice().sort(compareSummaryDesc);
  const pageOldest = cursorOf(rawPage[rawPage.length - 1]);
  const sortedPage = filterRemoved(state, rawPage, opts.sinceRemovalSeq);
  const oldestPaged = state.oldestPaged === null || compareSummaryDesc(pageOldest, state.oldestPaged) > 0
    ? pageOldest
    : state.oldestPaged;

  const byId = new Map<string, ExchangeSummary>();
  for (const item of sortedPage) {
    byId.set(item.id, item);
  }
  // Existing live-updated entries take precedence over older paged snapshots.
  for (const item of state.items) {
    byId.set(item.id, item);
  }
  const mergedAll = Array.from(byId.values()).sort(compareSummaryDesc);
  const items = mergedAll.length > cap ? mergedAll.slice(0, cap) : mergedAll;
  const indexById = buildIndexById(items);
  const hasMore = rawPage.length >= opts.pageLimit && items.length < cap;

  return { ...state, items, indexById, oldestPaged, hasMore };
}

export function applyRemovals(
  state: HistoryStoreState,
  ids: readonly string[],
): HistoryStoreState {
  if (ids.length === 0) return state;
  // Removals do not invalidate in-flight pages: remember the ids so late pages can be filtered.
  const removalSeq = state.removalSeq + 1;
  const tombstones = new Map(state.tombstones);
  for (const id of ids) {
    tombstones.delete(id);
    tombstones.set(id, removalSeq);
  }
  if (tombstones.size > MAX_TOMBSTONES) {
    let excess = tombstones.size - MAX_TOMBSTONES;
    for (const key of tombstones.keys()) {
      if (excess-- <= 0) break;
      tombstones.delete(key);
    }
  }
  let anyPresent = false;
  for (const id of ids) {
    if (state.indexById.has(id)) {
      anyPresent = true;
      break;
    }
  }
  if (!anyPresent) {
    return { ...state, removalSeq, tombstones };
  }
  const toRemove = new Set(ids);
  const items = state.items.filter(item => !toRemove.has(item.id));
  return {
    ...state,
    items,
    indexById: buildIndexById(items),
    removalSeq,
    tombstones,
  };
}

export function applyCleared(state: HistoryStoreState): HistoryStoreState {
  return {
    items: [],
    indexById: new Map(),
    oldestPaged: null,
    hasMore: false,
    generation: state.generation + 1,
    removalSeq: state.removalSeq,
    tombstones: new Map(),
  };
}

export function applyPortBatch(
  state: HistoryStoreState,
  events: readonly HistoryPortBatchEvent[],
  cap: number = MAX_IN_MEMORY_SUMMARIES,
): HistoryStoreState {
  if (events.length === 0) return state;
  let current = state;
  let pendingUpserts: ExchangeSummary[] = [];

  const flushUpserts = () => {
    if (pendingUpserts.length === 0) return;
    current = applyLiveBatch(current, pendingUpserts, cap);
    pendingUpserts = [];
  };

  for (const event of events) {
    if (event.type === 'exchange') {
      pendingUpserts.push(event.summary);
    } else if (event.type === 'exchanges-removed') {
      flushUpserts();
      current = applyRemovals(current, event.ids);
    } else if (event.type === 'cleared') {
      pendingUpserts = [];
      current = applyCleared(current);
    }
  }
  flushUpserts();
  return current;
}

export interface UpsertOptions {
  oldestPaged?: HistoryCursor | null;
  hasMore?: boolean;
}

export function upsertSummary(
  list: readonly ExchangeSummary[],
  summary: ExchangeSummary,
  cap: number = MAX_IN_MEMORY_SUMMARIES,
  opts: UpsertOptions = {},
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
  if (opts.hasMore && opts.oldestPaged && compareSummaryDesc(summary, opts.oldestPaged) > 0) {
    return list.slice(0, cap);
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
  opts: { preferPage?: boolean } = {},
): ExchangeSummary[] {
  if (page.length === 0) return existing.slice(0, cap);
  const byId = new Map<string, ExchangeSummary>();
  if (opts.preferPage) {
    for (const item of existing) byId.set(item.id, item);
    for (const item of page) byId.set(item.id, item);
  } else {
    for (const item of page) byId.set(item.id, item);
    // Existing (potentially live-updated) entries take precedence over older paged snapshots.
    for (const item of existing) byId.set(item.id, item);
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
