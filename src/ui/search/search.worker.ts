import { openDb, type Database } from '../../shared/db';
import { DEFAULT_MATCH_BATCH_SIZE, runDbSearch } from './engine';
import type { SearchWorkerRequest, SearchWorkerResponse } from './protocol';

interface WorkerScope {
  postMessage(message: SearchWorkerResponse): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<SearchWorkerRequest>) => void): void;
}

const workerScope = globalThis as unknown as WorkerScope;

let activeQueryId = 0;

async function runSearch(req: Extract<SearchWorkerRequest, { type: 'search' }>): Promise<void> {
  const { queryId, pattern, regex, maxBytesPerBody, maxTotalBytes } = req;
  const isCanceled = () => activeQueryId !== queryId;

  let db: Database | null = null;
  try {
    db = await openDb();
    if (isCanceled()) return;

    const result = await runDbSearch(db, {
      pattern,
      regex,
      maxBytesPerBody,
      maxTotalBytes,
      matchBatchSize: DEFAULT_MATCH_BATCH_SIZE,
      isCanceled,
      onMatches: ids => {
        if (!isCanceled()) {
          workerScope.postMessage({ type: 'matches', queryId, ids });
        }
      },
      onProgress: stats => {
        if (!isCanceled()) {
          workerScope.postMessage({ type: 'progress', queryId, stats });
        }
      },
    });

    if (isCanceled()) return;
    if (!result.ok) {
      workerScope.postMessage({ type: 'error', queryId, error: result.error });
    } else if (!result.canceled) {
      workerScope.postMessage({ type: 'done', queryId, stats: result.stats });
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
