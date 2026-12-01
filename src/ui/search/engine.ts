import type { Database } from '../../shared/db';
import type { BodyInfo, Exchange } from '../../shared/model';
import { compileMatcher, matchBytes, matchExchangeMetadata } from './match';
import type { SearchStats } from './protocol';

export const DEFAULT_SEARCH_PAGE_SIZE = 128;
export const DEFAULT_MATCH_BATCH_SIZE = 500;
export const DEFAULT_PROGRESS_INTERVAL_MS = 180;

export interface RunDbSearchOptions {
  pattern: string;
  regex: boolean;
  maxBytesPerBody: number;
  maxTotalBytes: number;
  isCanceled?: () => boolean;
  onMatches?: (ids: string[]) => void;
  onProgress?: (stats: SearchStats) => void;
  pageSize?: number;
  matchBatchSize?: number;
  progressIntervalMs?: number;
  yieldBetweenPages?: () => Promise<void>;
}

export type RunDbSearchResult =
  | { ok: true; canceled: boolean; stats: SearchStats; matchedCount: number }
  | { ok: false; error: string };

function defaultYield(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

async function readExchangeBatch(
  db: Database,
  beforeStartedAt: number | undefined,
  beforeId: string | undefined,
  limit: number,
): Promise<Exchange[]> {
  const rows: Exchange[] = [];
  const range = beforeStartedAt === undefined
    ? undefined
    : IDBKeyRange.upperBound(beforeStartedAt, beforeId === undefined);
  const tx = db.transaction('exchanges');
  let cursor = await tx.store.index('by-startedAt').openCursor(range, 'prev');
  if (cursor && beforeId !== undefined && cursor.key === beforeStartedAt && cursor.primaryKey > beforeId) {
    cursor = await cursor.continuePrimaryKey(beforeStartedAt, beforeId);
  }
  if (cursor && cursor.key === beforeStartedAt && cursor.primaryKey === beforeId) {
    cursor = await cursor.continue();
  }
  while (cursor && rows.length < limit) {
    rows.push(cursor.value);
    if (rows.length === limit) break;
    cursor = await cursor.continue();
  }
  await tx.done;
  return rows;
}

export async function runDbSearch(
  db: Database,
  opts: RunDbSearchOptions,
): Promise<RunDbSearchResult> {
  const isCanceled = opts.isCanceled ?? (() => false);
  const compiled = compileMatcher({
    pattern: opts.pattern,
    regex: opts.regex,
    caseSensitive: false,
  });
  if (!compiled.ok) {
    return { ok: false, error: compiled.error };
  }

  const maxBytesPerBody = Math.max(1, Math.trunc(opts.maxBytesPerBody));
  const maxTotalBytes = Math.max(1, Math.trunc(opts.maxTotalBytes));
  const pageSize = Math.max(1, Math.trunc(opts.pageSize ?? DEFAULT_SEARCH_PAGE_SIZE));
  const matchBatchSize = Math.max(1, Math.trunc(opts.matchBatchSize ?? DEFAULT_MATCH_BATCH_SIZE));
  const progressIntervalMs = Math.max(1, Math.trunc(opts.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS));
  const yieldBetweenPages = opts.yieldBetweenPages ?? defaultYield;

  const stats: SearchStats = { scannedBytes: 0, skippedBodies: 0, truncated: false };
  let matchedCount = 0;
  let matchBatch: string[] = [];
  let beforeStartedAt: number | undefined;
  let beforeId: string | undefined;
  let lastProgressAt = Date.now();

  const flushMatches = () => {
    if (matchBatch.length === 0 || isCanceled()) return;
    const batch = matchBatch;
    matchBatch = [];
    opts.onMatches?.(batch);
  };

  const maybeReportProgress = () => {
    const now = Date.now();
    if (now - lastProgressAt >= progressIntervalMs && !isCanceled()) {
      lastProgressAt = now;
      flushMatches();
      opts.onProgress?.({ ...stats });
    }
  };

  const scanBody = async (bodyInfo: BodyInfo): Promise<boolean> => {
    if (bodyInfo.state !== 'captured' || !bodyInfo.bodyId) return false;
    if (stats.scannedBytes >= maxTotalBytes) {
      stats.skippedBodies += 1;
      stats.truncated = true;
      return false;
    }
    if (isCanceled()) return false;

    const record = await db.get('bodies', bodyInfo.bodyId);
    if (isCanceled() || !record || record.data.byteLength === 0) return false;

    const remaining = Math.max(0, maxTotalBytes - stats.scannedBytes);
    const limit = Math.min(maxBytesPerBody, remaining);
    const result = matchBytes(record.data, compiled.matcher, {
      maxBytes: limit,
      isCanceled,
    });

    if (result.canceled) return false;
    stats.scannedBytes += result.scannedBytes;

    if (result.matched) {
      return true;
    }
    if (result.truncated || record.data.byteLength > limit) {
      stats.skippedBodies += 1;
      stats.truncated = true;
    }
    return false;
  };

  while (!isCanceled()) {
    const batch = await readExchangeBatch(db, beforeStartedAt, beforeId, pageSize);
    if (batch.length === 0 || isCanceled()) break;

    const last = batch[batch.length - 1];
    beforeStartedAt = last.startedAt;
    beforeId = last.id;

    for (const exchange of batch) {
      if (isCanceled()) {
        return { ok: true, canceled: true, stats, matchedCount };
      }
      if (exchange.kind !== 'exchange') continue;

      let matched = matchExchangeMetadata(exchange, compiled.matcher);
      if (!matched) {
        matched = await scanBody(exchange.requestBody);
      }
      if (!matched && !isCanceled()) {
        matched = await scanBody(exchange.responseBody);
      }
      if (isCanceled()) {
        return { ok: true, canceled: true, stats, matchedCount };
      }

      if (matched) {
        matchedCount += 1;
        matchBatch.push(exchange.id);
        if (matchBatch.length >= matchBatchSize) {
          flushMatches();
        }
      }
      maybeReportProgress();
    }

    if (batch.length < pageSize) break;
    await yieldBetweenPages();
  }

  if (isCanceled()) {
    return { ok: true, canceled: true, stats, matchedCount };
  }

  flushMatches();
  return { ok: true, canceled: false, stats, matchedCount };
}
