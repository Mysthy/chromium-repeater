import { openDb } from '../../shared/db';
import type { PortMessage } from '../../shared/messages';
import type { RepeaterRun } from '../../shared/model';

type RunNotice = Extract<PortMessage, { type: 'repeater-run' }>;
export type Broadcast = (notice: RunNotice) => void;

function notice(run: RepeaterRun): RunNotice {
  return { type: 'repeater-run', runId: run.id, tabId: run.tabId, status: run.status };
}

export async function addRun(run: RepeaterRun, broadcast: Broadcast): Promise<void> {
  const db = await openDb();
  try {
    await db.add('repeaterRuns', run);
  } finally {
    db.close();
  }
  broadcast(notice(run));
}

export async function recoverPendingRuns(bootTime: number, broadcast: Broadcast): Promise<void> {
  const db = await openDb();
  const changed: RunNotice[] = [];
  try {
    const tx = db.transaction('repeaterRuns', 'readwrite');
    const update = async () => {
      let cursor = await tx.store.index('by-status').openCursor('pending');
      while (cursor) {
        const run = cursor.value;
        if (run.createdAt < bootTime) {
          run.status = 'outcome-unknown';
          run.error = 'Service worker restarted during send; not retried';
          run.endedAt = bootTime;
          await cursor.update(run);
          changed.push(notice(run));
        }
        cursor = await cursor.continue();
      }
    };
    await Promise.all([update(), tx.done]);
  } finally {
    db.close();
  }
  for (const message of changed) broadcast(message);
}

/**
 * Read-modify-write of one run in a single transaction; returns the stored run, or undefined if it vanished.
 * The request work and `tx.done` are awaited TOGETHER: when a write rejects, the transaction aborts and `tx.done`
 * rejects too, and that second rejection must never be left unhandled.
 */
export async function updateRun(
  id: string, change: (run: RepeaterRun) => void, broadcast: Broadcast,
): Promise<RepeaterRun | undefined> {
  const db = await openDb();
  let updated: RepeaterRun | undefined;
  try {
    const tx = db.transaction('repeaterRuns', 'readwrite');
    const work = (async () => {
      const run = await tx.store.get(id);
      if (run) {
        change(run);
        await tx.store.put(run);
        updated = run;
      }
    })();
    await Promise.all([work, tx.done]);
  } finally {
    db.close();
  }
  if (updated) broadcast(notice(updated));
  return updated;
}
