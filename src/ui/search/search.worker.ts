import type { IDBPDatabase } from 'idb';
import { openDb, type RepeaterDB } from '../../shared/db';
import type { BodyInfo, Exchange } from '../../shared/model';
import { compileMatcher, matchBytes, matchExchangeMetadata } from './match';
import type { SearchStats, SearchWorkerRequest, SearchWorkerResponse } from './protocol';

interface WorkerScope {
  postMessage(message: SearchWorkerResponse): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<SearchWorkerRequest>) => void): void;
}

const workerScope = globalThis as unknown as WorkerScope;

const PAGE_SIZE = 64;
const MATCH_BATCH_SIZE = 50;
const PROGRESS_INTERVAL_MS = 180;

let activeQueryId = 0;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

async function readExchangeBatch(
  db: IDBPDatabase<RepeaterDB>,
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

async function runSearch(req: Extract<SearchWorkerRequest, { type: 'search' }>): Promise<void> {
  const { queryId, pattern, regex } = req;
  const maxBytesPerBody = Math.max(1, Math.trunc(req.maxBytesPerBody));
  const maxTotalBytes = Math.max(1, Math.trunc(req.maxTotalBytes));

  const isCanceled = () => activeQueryId !== queryId;

  const compiled = compileMatcher({ pattern, regex, caseSensitive: false });
  if (!compiled.ok) {
    if (!isCanceled()) {
      workerScope.postMessage({ type: 'error', queryId, error: compiled.error });
    }
    return;
  }

  let db: IDBPDatabase<RepeaterDB> | null = null;
  try {
    db = await openDb();
    if (isCanceled()) return;

    const stats: SearchStats = { scannedBytes: 0, skippedBodies: 0, truncated: false };
    let matchBatch: string[] = [];
    let beforeStartedAt: number | undefined;
    let beforeId: string | undefined;
    let lastProgressAt = Date.now();

    const flushMatches = () => {
      if (matchBatch.length === 0 || isCanceled()) return;
      workerScope.postMessage({ type: 'matches', queryId, ids: matchBatch });
      matchBatch = [];
    };

    const maybeReportProgress = () => {
      const now = Date.now();
      if (now - lastProgressAt >= PROGRESS_INTERVAL_MS && !isCanceled()) {
        lastProgressAt = now;
        flushMatches();
        workerScope.postMessage({ type: 'progress', queryId, stats: { ...stats } });
      }
    };

    const scanBody = async (bodyInfo: BodyInfo): Promise<boolean> => {
      if (bodyInfo.state !== 'captured' || !bodyInfo.bodyId) return false;
      if (stats.scannedBytes >= maxTotalBytes) {
        stats.skippedBodies += 1;
        stats.truncated = true;
        return false;
      }
      if (!db || isCanceled()) return false;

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
      const batch = await readExchangeBatch(db, beforeStartedAt, beforeId, PAGE_SIZE);
      if (batch.length === 0 || isCanceled()) break;

      const last = batch[batch.length - 1];
      beforeStartedAt = last.startedAt;
      beforeId = last.id;

      for (const exchange of batch) {
        if (isCanceled()) return;
        if (exchange.kind !== 'exchange') continue;

        let matched = matchExchangeMetadata(exchange, compiled.matcher);
        if (!matched) {
          matched = await scanBody(exchange.requestBody);
        }
        if (!matched && !isCanceled()) {
          matched = await scanBody(exchange.responseBody);
        }
        if (isCanceled()) return;

        if (matched) {
          matchBatch.push(exchange.id);
          if (matchBatch.length >= MATCH_BATCH_SIZE) {
            flushMatches();
          }
        }
        maybeReportProgress();
      }

      if (batch.length < PAGE_SIZE) break;
      // Yield between batches so cancel or superseding search messages are processed promptly.
      await yieldToEventLoop();
    }

    if (!isCanceled()) {
      flushMatches();
      workerScope.postMessage({ type: 'done', queryId, stats });
    }
  } catch (err) {
    if (!isCanceled()) {
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({ type: 'error', queryId, error: message || 'Search worker failed.' });
    }
  } finally {
    if (db) db.close();
  }
}

workerScope.addEventListener('message', event => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'cancel') {
    if (activeQueryId === msg.queryId) {
      activeQueryId = 0;
    }
    return;
  }
  if (msg.type === 'search') {
    activeQueryId = msg.queryId;
    void runSearch(msg);
  }
});
