import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { deleteDB, openDB } from 'idb';
import { DB_NAME, DB_VERSION, MIGRATIONS, closeSharedDb, deleteRepeaterTab, getBody, getExchange, listExchangesPage,
  listRecordings, listRepeaterTabs, listRunsForTab, openDb, putRepeaterTab, readResponsePair, upgradeDatabase, type Migration, type RepeaterDB } from './db';
import { exchange } from '../test/exchange';
import type { RepeaterTab } from './model';

test('loads comparison records across recordings and rejects bodies belonging to a different exchange', async () => {
  await deleteDB(DB_NAME);
  const db = await openDb();
  try {
    const responseBody = { state: 'captured', bodyId: 'one-body' } as const;
    await db.put('exchanges', exchange({ id: 'one', recordingId: 'r1', responseBody }));
    await db.put('exchanges', exchange({ id: 'two', recordingId: 'r2', responseBody }));
    await db.put('bodies', {
      id: 'one-body', exchangeId: 'one', part: 'response', data: Uint8Array.of(42), size: 1, createdAt: 1, lastAccessedAt: 1,
    });
    const [one, two] = await readResponsePair('one', 'two');
    assert.equal(one?.exchange.recordingId, 'r1');
    assert.deepEqual(one?.body?.data, Uint8Array.of(42));
    assert.equal(two?.exchange.recordingId, 'r2');
    assert.equal(two?.body, undefined);
    await db.delete('exchanges', 'one');
    assert.equal((await readResponsePair('one', 'two'))[0], undefined);
  } finally {
    db.close();
    await closeSharedDb();
    await deleteDB(DB_NAME);
  }
});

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
      wsConnections: { 'by-recording': 'recordingId', 'by-activity': 'lastActivityAt' },
      wsFrames: { 'by-time': 'at', 'by-payload': 'payloadAt' },
    };
    assert.deepEqual(Array.from(db.objectStoreNames).sort(), Object.keys(indexes).sort());
    for (const name of Object.keys(indexes) as (keyof typeof indexes)[]) {
      const store = db.transaction(name).store;
      assert.deepEqual(store.keyPath, name === 'meta' ? 'key' : name === 'wsFrames' ? ['connectionId', 'sequence'] : 'id');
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

test('every declared index answers real queries', async () => {
  await deleteDB(DB_NAME);
  const db = await openDb();
  try {
    await db.put('exchanges', exchange({ id: 'a', host: 'one.test', recordingId: 'r1', tabId: 1, startedAt: 30, lastAccessedAt: 300 }));
    await db.put('exchanges', exchange({ id: 'b', host: 'two.test', recordingId: 'r1', tabId: 2, startedAt: 10, lastAccessedAt: 100 }));
    await db.put('exchanges', exchange({ id: 'c', host: 'one.test', recordingId: 'r2', tabId: 2, startedAt: 20, lastAccessedAt: 200 }));
    const ids = (rows: { id: string }[]) => rows.map(r => r.id).sort();
    assert.deepEqual(ids(await db.getAllFromIndex('exchanges', 'by-host', 'one.test')), ['a', 'c']);
    assert.deepEqual(ids(await db.getAllFromIndex('exchanges', 'by-recording', 'r1')), ['a', 'b']);
    assert.deepEqual(ids(await db.getAllFromIndex('exchanges', 'by-tab', 2)), ['b', 'c']);
    assert.deepEqual((await db.getAllFromIndex('exchanges', 'by-startedAt')).map(e => e.id), ['b', 'c', 'a']);
    assert.deepEqual((await db.getAllFromIndex('exchanges', 'by-lastAccessed')).map(e => e.id), ['b', 'c', 'a']);
    assert.deepEqual(ids(await db.getAllFromIndex('exchanges', 'by-lastAccessed', IDBKeyRange.bound(150, 350))), ['a', 'c']);
    assert.equal(await db.countFromIndex('exchanges', 'by-host', 'missing.test'), 0);
    for (const [id, exchangeId, lastAccessedAt] of [['p', 'a', 5], ['q', 'a', 1], ['s', 'b', 9]] as const) {
      await db.put('bodies', { id, exchangeId, part: 'response', data: Uint8Array.of(1), size: 1, createdAt: 0, lastAccessedAt });
    }
    assert.deepEqual(ids(await db.getAllFromIndex('bodies', 'by-exchange', 'a')), ['p', 'q']);
    assert.deepEqual((await db.getAllFromIndex('bodies', 'by-lastAccessed')).map(b => b.id), ['q', 'p', 's']);
    await db.put('recordings', { id: 'r1', tabId: 1, source: 'cdp', startedAt: 0 });
    await db.put('recordings', { id: 'r2', tabId: 2, source: 'webRequest', startedAt: 0 });
    assert.deepEqual((await db.getAllFromIndex('recordings', 'by-tab', 2)).map(r => r.id), ['r2']);
    for (const [id, order] of [['x', 3], ['y', 1], ['z', 2]] as const) {
      await db.put('repeaterTabs', { id, title: id, order, raw: '', target: { scheme: 'http', host: 'h' }, createdAt: 0, updatedAt: 0 });
    }
    assert.deepEqual((await db.getAllFromIndex('repeaterTabs', 'by-order')).map(t => t.id), ['y', 'z', 'x']);
    for (const [id, tabId, status] of [['1', 't1', 'pending'], ['2', 't1', 'completed'], ['3', 't2', 'pending']] as const) {
      await db.put('repeaterRuns', { id, tabId, createdAt: 0, status, method: 'GET', url: 'http://h/', requestRaw: '', lintIssues: [] });
    }
    assert.deepEqual(ids(await db.getAllFromIndex('repeaterRuns', 'by-tab', 't1')), ['1', '2']);
    assert.deepEqual(ids(await db.getAllFromIndex('repeaterRuns', 'by-status', 'pending')), ['1', '3']);
    await db.put('meta', { key: 'k', value: { nested: [1] } });
    assert.deepEqual((await db.get('meta', 'k'))?.value, { nested: [1] });
    assert.deepEqual(ids(await db.getAll('exchanges')), ['a', 'b', 'c']);
  } finally { db.close(); await deleteDB(DB_NAME); }
});

test('reopening an up-to-date database does not run migrations again; upgrades pass oldVersion and the transaction', async () => {
  await deleteDB(DB_NAME);
  const calls: number[] = [];
  const counted: Migration[] = MIGRATIONS.map(m => ({ version: m.version, apply(db, tx, oldVersion) { calls.push(oldVersion); m.apply(db, tx, oldVersion); } }));
  const open = (version: number, migrations: Migration[]) => openDB<RepeaterDB>(DB_NAME, version, {
    upgrade(db, oldVersion, newVersion, tx) { upgradeDatabase(db, tx, oldVersion, newVersion, migrations); },
  });
  let db = await open(1, counted);
  await db.put('exchanges', exchange({ id: 'old', host: 'h.test' }));
  db.close();
  assert.deepEqual(calls, [0]);
  db = await open(1, counted);
  assert.deepEqual(calls, [0]);
  assert.equal((await db.get('exchanges', 'old'))?.host, 'h.test');
  db.close();

  const seen: { oldVersion: number; stores: string[] }[] = [];
  const second: Migration = {
    version: DB_VERSION + 1,
    apply(database, tx, oldVersion) {
      seen.push({ oldVersion, stores: Array.from(tx.objectStoreNames).sort() });
      // The upgrade transaction can reach existing data, e.g. to backfill a field, and may add indexes.
      void tx.objectStore('exchanges').openCursor().then(async function walk(cursor): Promise<void> {
        if (!cursor) return;
        await cursor.update({ ...cursor.value, host: cursor.value.host.toUpperCase() });
        return cursor.continue().then(walk);
      });
      tx.objectStore('exchanges').createIndex('by-url' as never, 'url' as never);
      database.createObjectStore('meta2' as never);
    },
  };
  db = await open(DB_VERSION + 1, [...counted, second]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].oldVersion, 1);
  assert.deepEqual(seen[0].stores, ['bodies', 'exchanges', 'meta', 'recordings', 'repeaterRuns', 'repeaterTabs', 'wsConnections', 'wsFrames']);
  assert.deepEqual(calls, [0, 1]);
  assert.equal(db.version, DB_VERSION + 1);
  assert.equal((await db.get('exchanges', 'old'))?.host, 'H.TEST');
  assert.ok(Array.from(db.objectStoreNames).includes('meta2' as never));
  db.close();
  await deleteDB(DB_NAME);
  // Opening a fresh database at a newer version runs every migration once, in order, from version zero.
  const order: number[] = [];
  const log = (m: Migration): Migration => ({ version: m.version, apply(db2, tx, old) { order.push(m.version * 10 + old); if (m.version === 1) m.apply(db2, tx, old); } });
  db = await open(2, [log({ version: 2, apply() { /* noop */ } }), log(MIGRATIONS[0])]);
  assert.deepEqual(order, [10, 20]);
  db.close();
  await deleteDB(DB_NAME);
});

test('a connection steps aside (blocking) so an upgrade is never stuck, and the shared connection recovers', async () => {
  await deleteDB(DB_NAME);
  let gone = 0;
  const holder = await openDb(() => { gone++; });
  const upgraded = await openDB(DB_NAME, DB_VERSION + 1);
  assert.equal(gone, 1);
  assert.throws(() => holder.transaction('exchanges'), { name: 'InvalidStateError' });
  upgraded.close();
  await deleteDB(DB_NAME);

  await putRepeaterTab({ id: 'cached', title: '', order: 1, raw: '', target: { scheme: 'http', host: 'h' }, createdAt: 0, updatedAt: 0 });
  assert.equal((await listRepeaterTabs()).length, 1);
  // Deleting the database while the cached read connection is open must not hang: it closes itself.
  await deleteDB(DB_NAME);
  assert.deepEqual(await listRepeaterTabs(), []);
  await closeSharedDb();
  await deleteDB(DB_NAME);
});
