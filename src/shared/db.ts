import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction, type StoreNames } from 'idb';
import { toSummary, type BodyRecord, type Exchange, type ExchangeSummary, type IntruderAttack,
  type IntruderResult, type Recording, type RepeaterRun, type RepeaterTab } from './model';
import type { WebSocketConnection, WebSocketFrameRecord } from './websocket';

export const DB_NAME = 'chromium-repeater';
export const DB_VERSION = 3;
export interface RepeaterDB extends DBSchema {
  exchanges: { key: string; value: Exchange; indexes: {
    'by-startedAt': number; 'by-host': string; 'by-recording': string; 'by-tab': number; 'by-lastAccessed': number;
  } };
  bodies: { key: string; value: BodyRecord; indexes: { 'by-exchange': string; 'by-lastAccessed': number } };
  recordings: { key: string; value: Recording; indexes: { 'by-tab': number } };
  repeaterTabs: { key: string; value: RepeaterTab; indexes: { 'by-order': number } };
  repeaterRuns: { key: string; value: RepeaterRun; indexes: { 'by-tab': string; 'by-status': string } };
  intruderAttacks: { key: string; value: IntruderAttack; indexes: { 'by-createdAt': number; 'by-status': string } };
  intruderResults: { key: string; value: IntruderResult; indexes: { 'by-attack': string } };
  meta: { key: string; value: { key: string; value: unknown } };
  wsConnections: { key: string; value: WebSocketConnection; indexes: { 'by-recording': string; 'by-activity': number } };
  wsFrames: { key: [string, number]; value: WebSocketFrameRecord; indexes: { 'by-time': number; 'by-payload': number } };
}

export type Database = IDBPDatabase<RepeaterDB>;
/** The versionchange transaction of an upgrade: lets a migration read and rewrite existing records. */
export type UpgradeTransaction = IDBPTransaction<RepeaterDB, StoreNames<RepeaterDB>[], 'versionchange'>;
export interface Migration {
  /** The schema version this migration upgrades the database to. */
  version: number;
  apply(db: Database, tx: UpgradeTransaction, oldVersion: number): void;
}
export const MIGRATIONS: readonly Migration[] = [{
  version: 1,
  apply(db) {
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
}, {
  version: 2,
  apply(db) {
    // Intruder (M10). Added alongside the existing stores; a v1 database upgrades in place, keeping HTTP + Repeater data.
    const attacks = db.createObjectStore('intruderAttacks', { keyPath: 'id' });
    attacks.createIndex('by-createdAt', 'createdAt');
    attacks.createIndex('by-status', 'status');
    // Result ids embed a zero-padded index (intruderResultId) so a by-attack cursor yields rows in send order.
    db.createObjectStore('intruderResults', { keyPath: 'id' }).createIndex('by-attack', 'attackId');
  },
}, {
  version: 3,
  apply(db) {
    // WebSocket journal (history-vnext). Added alongside existing stores; keeps HTTP + Repeater + Intruder data.
    const connections = db.createObjectStore('wsConnections', { keyPath: 'id' });
    connections.createIndex('by-recording', 'recordingId');
    connections.createIndex('by-activity', 'lastActivityAt');
    const frames = db.createObjectStore('wsFrames', { keyPath: ['connectionId', 'sequence'] });
    frames.createIndex('by-time', 'at');
    frames.createIndex('by-payload', 'payloadAt');
  },
}];

/** Runs, in version order, every migration newer than `oldVersion` and not newer than `newVersion`. */
export function upgradeDatabase(db: Database, tx: UpgradeTransaction, oldVersion: number, newVersion: number | null,
  migrations: readonly Migration[] = MIGRATIONS): void {
  const target = newVersion ?? DB_VERSION;
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (oldVersion < migration.version && migration.version <= target) migration.apply(db, tx, oldVersion);
  }
}

/**
 * Opens an independent connection (the caller closes it). The connection steps aside when another context
 * wants to upgrade or delete the database (`versionchange` -> `blocking`), so an upgrade is never stuck behind it.
 */
export function openDb(onGone?: () => void): Promise<Database> {
  const opening: Promise<Database> = openDB<RepeaterDB>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion, newVersion, tx) { upgradeDatabase(db, tx, oldVersion, newVersion); },
    blocked() {
      // An older connection in another tab/worker has not closed yet; the open completes once it does.
      console.warn('[chromium-repeater] database open is blocked by another connection');
    },
    blocking() {
      onGone?.();
      void opening.then(db => db.close());
    },
    terminated() { onGone?.(); },
  });
  return opening;
}

// One cached connection serves all read helpers. It is dropped when the browser closes it or when it blocks an upgrade.
let shared: Promise<Database> | undefined;
function sharedDb(): Promise<Database> {
  if (!shared) {
    const opening: Promise<Database> = openDb(() => { if (shared === opening) shared = undefined; });
    shared = opening;
    opening.catch(() => { if (shared === opening) shared = undefined; });
  }
  return shared;
}
/** Closes the cached connection used by the read helpers (the next call reopens it). */
export async function closeSharedDb(): Promise<void> {
  const current = shared;
  shared = undefined;
  if (current) (await current.catch(() => undefined))?.close();
}
async function withDb<T>(run: (db: Database) => Promise<T>): Promise<T> {
  try {
    return await run(await sharedDb());
  } catch (error) {
    // The cached connection may have been closed by the browser between calls: retry once on a fresh one.
    if (!(error instanceof Error) || error.name !== 'InvalidStateError') throw error;
    await closeSharedDb();
    return run(await sharedDb());
  }
}
export const getExchange = (id: string) => withDb(db => db.get('exchanges', id));
export const getBody = (id: string) => withDb(db => db.get('bodies', id));
/** Reads many bodies in ONE readonly transaction (instead of one transaction per body). Missing ids are skipped. */
export function getBodies(ids: readonly string[]) {
  return withDb(async db => {
    const tx = db.transaction('bodies');
    const records = await Promise.all(ids.map(id => tx.store.get(id)));
    await tx.done;
    return new Map(records.flatMap((r, i) => (r ? [[ids[i], r] as const] : [])));
  });
}

export interface CapturedResponseSnapshot {
  exchange: Exchange;
  body?: BodyRecord;
}

export function readResponsePair(leftId: string, rightId: string) {
  return withDb(async db => {
    const tx = db.transaction(['exchanges', 'bodies'], 'readonly');
    const exchanges = tx.objectStore('exchanges');
    const bodies = tx.objectStore('bodies');
    async function read(id: string): Promise<CapturedResponseSnapshot | undefined> {
      const exchange = await exchanges.get(id);
      if (exchange?.kind !== 'exchange') return undefined;
      const { state, bodyId } = exchange.responseBody;
      const body = state === 'captured' && bodyId ? await bodies.get(bodyId) : undefined;
      return {
        exchange,
        body: body?.exchangeId === exchange.id && body.part === 'response' ? body : undefined,
      };
    }
    const pair = await Promise.all([read(leftId), read(rightId)] as const);
    await tx.done;
    return pair;
  });
}

export const listIntruderAttacks = () => withDb(db => db.getAllFromIndex('intruderAttacks', 'by-createdAt'));
export const getIntruderAttack = (id: string) => withDb(db => db.get('intruderAttacks', id));
/** Results of one attack, in send order (the id's zero-padded index sorts the by-attack index). */
export const listIntruderResults = (attackId: string) =>
  withDb(db => db.getAllFromIndex('intruderResults', 'by-attack', attackId));

/** Removes an attack and every one of its results in a single transaction. */
export function deleteIntruderAttack(attackId: string): Promise<void> {
  return withDb(async db => {
    const tx = db.transaction(['intruderAttacks', 'intruderResults'], 'readwrite');
    const results = tx.objectStore('intruderResults');
    const work = (async () => {
      await tx.objectStore('intruderAttacks').delete(attackId);
      let cursor = await results.index('by-attack').openCursor(attackId);
      while (cursor) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
    })();
    await Promise.all([work, tx.done]);
  });
}

/** Every exchange summary, newest first, up to `cap`, in one transaction — the input to the Target site map. */
export function listAllExchangeSummaries(cap = 50_000): Promise<ExchangeSummary[]> {
  return withDb(async db => {
    const out: ExchangeSummary[] = [];
    const tx = db.transaction('exchanges');
    let cursor = await tx.store.index('by-startedAt').openCursor(null, 'prev');
    while (cursor && out.length < cap) {
      // capture-gap markers (url '') are not traffic and would show up as a fake "(unknown)" host.
      if (cursor.value.kind === 'exchange') out.push(toSummary(cursor.value));
      cursor = await cursor.continue();
    }
    await tx.done;
    return out;
  });
}

/** Full exchange records, newest first, up to `cap`, in one transaction — the input to the passive scanner. */
export function listAllExchanges(cap = 2000): Promise<Exchange[]> {
  return withDb(async db => {
    const out: Exchange[] = [];
    const tx = db.transaction('exchanges');
    let cursor = await tx.store.index('by-startedAt').openCursor(null, 'prev');
    while (cursor && out.length < cap) {
      if (cursor.value.kind === 'exchange') out.push(cursor.value);
      cursor = await cursor.continue();
    }
    await tx.done;
    return out;
  });
}

export const listRecordings = () => withDb(db => db.getAll('recordings'));
export const listWebSocketConnections = () => withDb(db => db.getAllFromIndex('wsConnections', 'by-activity'));
export const getWebSocketFrame = (id: string, sequence: number) => withDb(db => db.get('wsFrames', [id, sequence]));

export function webSocketFrameRange(id: string, before: number = Number.MAX_SAFE_INTEGER) {
  return IDBKeyRange.bound([id, 0], [id, before], false, true);
}

export function listWebSocketFrames(id: string, before?: number, limit = 100) {
  return withDb(async db => {
    const tx = db.transaction('wsFrames');
    const range = webSocketFrameRange(id, before);
    const total = tx.store.count(webSocketFrameRange(id));
    const frames: Omit<WebSocketFrameRecord, 'payload' | 'payloadAt'>[] = [];
    let cursor = await tx.store.openCursor(range, 'prev');
    while (cursor && frames.length <= limit) {
      const { payload: _payload, payloadAt: _indexed, ...metadata } = cursor.value;
      frames.push(metadata);
      if (frames.length > limit) break;
      cursor = await cursor.continue();
    }
    const result = { frames: frames.slice(0, limit), hasMore: frames.length > limit, total: await total };
    await tx.done;
    return result;
  });
}
export const listRepeaterTabs = () => withDb(db => db.getAllFromIndex('repeaterTabs', 'by-order'));
export const listRunsForTab = (tabId: string) => withDb(db => db.getAllFromIndex('repeaterRuns', 'by-tab', tabId));
export const putRepeaterTab = (tab: RepeaterTab) => withDb(db => db.put('repeaterTabs', tab));
/** Deletes a Repeater tab AND every run recorded for it (runs hold unredacted credentials and response bodies). */
export function deleteRepeaterTab(id: string): Promise<void> {
  return withDb(async db => {
    const tx = db.transaction(['repeaterTabs', 'repeaterRuns'], 'readwrite');
    const work = (async () => {
      await tx.objectStore('repeaterTabs').delete(id);
      let cursor = await tx.objectStore('repeaterRuns').index('by-tab').openCursor(id);
      while (cursor) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
    })();
    await Promise.all([work, tx.done]);
  });
}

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
