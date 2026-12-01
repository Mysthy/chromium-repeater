import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DB_NAME, closeSharedDb, openDb } from '../../shared/db';
import type { RepeaterRun } from '../../shared/model';
import { createRunReader } from './runReader';

const run = (id: string, tabId = 'tab-1'): RepeaterRun => ({
  id, tabId, createdAt: 1, status: 'completed', method: 'GET', url: 'https://a.test/', requestRaw: '', lintIssues: [],
  response: { status: 200, statusText: 'OK', headers: [], headersSource: 'fetch', bodyState: 'captured', body: Uint8Array.of(1, 2) },
});

describe('createRunReader', () => {
  beforeEach(async () => {
    await closeSharedDb();
    await deleteDB(DB_NAME);
    const db = await openDb();
    await db.put('repeaterRuns', run('r1'));
    await db.put('repeaterRuns', run('r2', 'tab-2'));
    db.close();
  });
  afterEach(() => deleteDB(DB_NAME));

  it('reads one run by id, and undefined for an unknown id', async () => {
    const reader = createRunReader();
    expect(await reader.get('r1')).toEqual(run('r1'));
    expect((await reader.get('r2'))?.tabId).toBe('tab-2');
    expect(await reader.get('missing')).toBeUndefined();
    reader.close();
  });

  it('reuses its connection and reopens after the browser dropped it', async () => {
    let opened = 0;
    let gone: (() => void) | undefined;
    const reader = createRunReader(onGone => {
      opened++;
      gone = onGone;
      return openDb(onGone);
    });
    await reader.get('r1');
    await reader.get('r1');
    expect(opened).toBe(1);
    gone?.();
    expect((await reader.get('r1'))?.id).toBe('r1');
    expect(opened).toBe(2);
    reader.close();
  });
});
