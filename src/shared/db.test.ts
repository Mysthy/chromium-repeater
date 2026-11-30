import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { deleteDB } from 'idb';
import { DB_NAME, DB_VERSION, deleteRepeaterTab, getBody, getExchange, listExchangesPage,
  listRecordings, listRepeaterTabs, listRunsForTab, openDb, putRepeaterTab } from './db';
import { exchange } from '../test/exchange';
import type { RepeaterTab } from './model';

test('migrates from version zero, creates every key/index, retains records on reopen', async () => {
  await deleteDB(DB_NAME);
  const db = await openDb();
  try {
    assert.equal(db.version, DB_VERSION);
    const indexes = {
      exchanges: { 'by-startedAt': 'startedAt', 'by-host': 'host', 'by-recording': 'recordingId', 'by-tab': 'tabId', 'by-lastAccessed': 'lastAccessedAt' },
      bodies: { 'by-exchange': 'exchangeId', 'by-lastAccessed': 'lastAccessedAt' },
      recordings: { 'by-tab': 'tabId' }, repeaterTabs: { 'by-order': 'order' },
      repeaterRuns: { 'by-tab': 'tabId', 'by-status': 'status' }, meta: {},
    };
    assert.deepEqual(Array.from(db.objectStoreNames).sort(), Object.keys(indexes).sort());
    for (const name of Object.keys(indexes) as (keyof typeof indexes)[]) {
      const store = db.transaction(name).store;
      assert.equal(store.keyPath, name === 'meta' ? 'key' : 'id');
      assert.deepEqual(Array.from(store.indexNames).sort(), Object.keys(indexes[name]).sort());
      for (const [key, path] of Object.entries(indexes[name])) {
        assert.equal(store.index(key as typeof store.indexNames[number]).keyPath, path);
      }
    }
    for (const [id, startedAt] of [['a', 10], ['b', 20], ['c', 20], ['d', 30]] as const) {
      await db.put('exchanges', exchange({ id, startedAt }));
    }
    await db.put('bodies', { id: 'body', exchangeId: 'a', part: 'response', data: Uint8Array.of(0, 255),
      size: 2, createdAt: 1, lastAccessedAt: 1 });
    await db.put('recordings', { id: 'r', tabId: 1, source: 'cdp', startedAt: 0 });
    await db.put('repeaterRuns', { id: 'run', tabId: 'other', createdAt: 2, status: 'pending', method: 'GET',
      url: 'http://localhost/', requestRaw: '', lintIssues: [] });
  } finally { db.close(); }
  try {
    assert.equal((await getExchange('a'))?.startedAt, 10);
    assert.equal(await getExchange('missing'), undefined);
    assert.deepEqual((await getBody('body'))?.data, Uint8Array.of(0, 255));
    assert.deepEqual((await listExchangesPage({ limit: 2 })).map(e => e.id), ['d', 'c']);
    assert.deepEqual((await listExchangesPage({ limit: 2, beforeStartedAt: 20, beforeId: 'c' })).map(e => e.id), ['b', 'a']);
    assert.deepEqual((await listExchangesPage({ limit: 3, beforeStartedAt: 20 })).map(e => e.id), ['a']);
    assert.deepEqual(await listExchangesPage({ limit: 0 }), []);
    assert.equal((await listRecordings())[0].id, 'r');
    assert.equal((await listRunsForTab('other'))[0].id, 'run');
    assert.deepEqual(await listRunsForTab('empty'), []);
    const tab: RepeaterTab = { id: 't', title: 'Request', order: 3, raw: '', target: { scheme: 'https', host: 'localhost' },
      createdAt: 0, updatedAt: 0 };
    await putRepeaterTab(tab);
    await putRepeaterTab({ ...tab, id: 'u', order: 1 });
    assert.deepEqual((await listRepeaterTabs()).map(t => t.id), ['u', 't']);
    await deleteRepeaterTab('u');
    assert.deepEqual(await listRepeaterTabs(), [tab]);
  } finally { await deleteDB(DB_NAME); }
});
