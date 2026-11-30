import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { toSummary, type BodyRecord, type Exchange, type ExchangeSummary, type Recording,
  type RepeaterRun, type RepeaterTab } from './model';

export const DB_NAME = 'chromium-repeater';
export const DB_VERSION = 1;
export interface RepeaterDB extends DBSchema {
  exchanges: { key: string; value: Exchange; indexes: {
    'by-startedAt': number; 'by-host': string; 'by-recording': string; 'by-tab': number; 'by-lastAccessed': number;
  } };
  bodies: { key: string; value: BodyRecord; indexes: { 'by-exchange': string; 'by-lastAccessed': number } };
  recordings: { key: string; value: Recording; indexes: { 'by-tab': number } };
  repeaterTabs: { key: string; value: RepeaterTab; indexes: { 'by-order': number } };
  repeaterRuns: { key: string; value: RepeaterRun; indexes: { 'by-tab': string; 'by-status': string } };
  meta: { key: string; value: { key: string; value: unknown } };
}

type Database = IDBPDatabase<RepeaterDB>;
const migrations = [{
  version: 1,
  apply(db: Database) {
    const exchanges = db.createObjectStore('exchanges', { keyPath: 'id' });
    exchanges.createIndex('by-startedAt', 'startedAt');
    exchanges.createIndex('by-host', 'host');
    exchanges.createIndex('by-recording', 'recordingId');
    exchanges.createIndex('by-tab', 'tabId');
    exchanges.createIndex('by-lastAccessed', 'lastAccessedAt');
    const bodies = db.createObjectStore('bodies', { keyPath: 'id' });
    bodies.createIndex('by-exchange', 'exchangeId');
    bodies.createIndex('by-lastAccessed', 'lastAccessedAt');
    db.createObjectStore('recordings', { keyPath: 'id' }).createIndex('by-tab', 'tabId');
    db.createObjectStore('repeaterTabs', { keyPath: 'id' }).createIndex('by-order', 'order');
    const runs = db.createObjectStore('repeaterRuns', { keyPath: 'id' });
    runs.createIndex('by-tab', 'tabId');
    runs.createIndex('by-status', 'status');
    db.createObjectStore('meta', { keyPath: 'key' });
  },
}];

export function openDb(): Promise<Database> {
  const opening = openDB<RepeaterDB>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion, newVersion) {
      for (const migration of migrations) {
        if (oldVersion < migration.version && migration.version <= (newVersion ?? DB_VERSION)) migration.apply(db);
      }
    },
    blocking() { void opening.then(db => db.close()); },
  });
  return opening;
}

// Each helper owns its connection. Public openDb callers may independently close theirs.
async function withDb<T>(read: (db: Database) => Promise<T>): Promise<T> {
  const db = await openDb();
  try { return await read(db); } finally { db.close(); }
}
export const getExchange = (id: string) => withDb(db => db.get('exchanges', id));
export const getBody = (id: string) => withDb(db => db.get('bodies', id));
export const listRecordings = () => withDb(db => db.getAll('recordings'));
export const listRepeaterTabs = () => withDb(db => db.getAllFromIndex('repeaterTabs', 'by-order'));
export const listRunsForTab = (tabId: string) => withDb(db => db.getAllFromIndex('repeaterRuns', 'by-tab', tabId));
export const putRepeaterTab = (tab: RepeaterTab) => withDb(db => db.put('repeaterTabs', tab));
export const deleteRepeaterTab = (id: string) => withDb(db => db.delete('repeaterTabs', id));

export function listExchangesPage({ beforeStartedAt, beforeId, limit }: {
  beforeStartedAt?: number; beforeId?: string; limit: number;
}): Promise<ExchangeSummary[]> {
  return withDb(async db => {
    const rows: ExchangeSummary[] = [];
    if (!Number.isSafeInteger(limit) || limit <= 0) return rows;
    const range = beforeStartedAt === undefined ? undefined : IDBKeyRange.upperBound(beforeStartedAt, beforeId === undefined);
    const tx = db.transaction('exchanges');
    let cursor = await tx.store.index('by-startedAt').openCursor(range, 'prev');
    // A timestamp alone is an exclusive boundary. Supplying the previous row's id also pages ties.
    if (cursor && beforeId !== undefined && cursor.key === beforeStartedAt && cursor.primaryKey > beforeId) {
      cursor = await cursor.continuePrimaryKey(beforeStartedAt, beforeId);
    }
    if (cursor && cursor.key === beforeStartedAt && cursor.primaryKey === beforeId) cursor = await cursor.continue();
    while (cursor && rows.length < limit) {
      rows.push(toSummary(cursor.value));
      if (rows.length === limit) break;
      cursor = await cursor.continue();
    }
    await tx.done;
    return rows;
  });
}
