import { openDb } from '../../shared/db';
import type { IntruderAttack, IntruderResult } from '../../shared/model';

/**
 * Persistence for Intruder attacks and their result rows. The service worker is the sole writer; the UI only reads.
 * Each helper opens its own short-lived connection (like the Repeater store) so a write never blocks a UI upgrade.
 */
export async function addAttack(attack: IntruderAttack): Promise<void> {
  const db = await openDb();
  try {
    await db.add('intruderAttacks', attack);
  } finally {
    db.close();
  }
}

export async function putAttack(attack: IntruderAttack): Promise<void> {
  const db = await openDb();
  try {
    await db.put('intruderAttacks', attack);
  } finally {
    db.close();
  }
}

export async function putResult(result: IntruderResult): Promise<void> {
  const db = await openDb();
  try {
    await db.put('intruderResults', result);
  } finally {
    db.close();
  }
}

/** Boot recovery: an attack left running/paused by a dead worker is marked stopped (sends are never auto-resumed). */
export async function recoverRunningAttacks(bootTime: number): Promise<IntruderAttack[]> {
  const db = await openDb();
  const changed: IntruderAttack[] = [];
  try {
    const tx = db.transaction('intruderAttacks', 'readwrite');
    const pass = async (status: 'running' | 'paused') => {
      let c = await tx.store.index('by-status').openCursor(status);
      while (c) {
        const attack = c.value;
        attack.status = 'stopped';
        attack.endedAt = bootTime;
        attack.error = 'Service worker restarted during attack; not resumed';
        await c.update(attack);
        changed.push(attack);
        c = await c.continue();
      }
    };
    const work = (async () => {
      await pass('running');
      await pass('paused');
    })();
    await Promise.all([work, tx.done]);
  } finally {
    db.close();
  }
  return changed;
}
