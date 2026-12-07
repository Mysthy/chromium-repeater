/**
 * The service worker is the ONLY writer of exchanges, bodies and recordings.
 * Batches writes (<= flushIntervalMs or maxBatch items), enforces the storage caps (LRU) and retention,
 * and broadcasts {id, summary} only after the data is committed.
 *
 * Failure handling: a failed batch is kept for the next attempt, retries back off exponentially and at most
 * one timer/batch-triggered flush is queued at a time. Pending memory is bounded (bodies beyond the cap are
 * dropped and their rows become 'error'). QuotaExceededError evicts least-recently-used bodies and retries.
 */
import type { IDBPDatabase, IDBPTransaction } from 'idb';
import { openDb, type RepeaterDB } from '../../shared/db';
import type { PortMessage } from '../../shared/messages';
import { toSummary, type BodyRecord, type Exchange, type Recording } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import { withoutWebSocketPayload, type WebSocketConnection, type WebSocketFrameRecord } from '../../shared/websocket';
import { HISTORY_WRITE_STORES, WS_BYTES_KEY, writeWebSocketJournal } from './websocket';

type Db = IDBPDatabase<RepeaterDB>;
type PruneTx = IDBPTransaction<RepeaterDB, ['exchanges', 'bodies', 'meta'], 'readwrite'>;
const BODY_BYTES_META_KEY = 'bodyStoreBytes';
const DAY_MS = 24 * 60 * 60 * 1000;
const DELETE_CHUNK = 500;
/** Finished Intruder attacks kept by retention (newest first); older ones and their results are deleted. */
export const MAX_KEPT_INTRUDER_ATTACKS = 20;
const MAX_BACKOFF_MS = 30_000;
const MAX_DROPPED_REMEMBERED = 5000;
const MAX_PENDING_SOCKETS = 512;
const MAX_PENDING_FRAMES = 1024;
const MAX_PENDING_FRAME_BYTES = 2 * 1024 * 1024;
/** Share of the stored body bytes freed on QuotaExceededError (at least the size of the failed batch). */
const QUOTA_EVICT_SHARE = 0.25;
export const DROPPED_BODY_REASON = 'body dropped: storage writes keep failing and the pending queue is full';

const isQuotaError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'QuotaExceededError';

export interface WriterOptions {
  getSettings: () => Settings;
  broadcast: (message: PortMessage) => void;
  now?: () => number;
  openDb?: () => Promise<Db>;
  flushIntervalMs?: number;
  maxBatch?: number;
  retentionIntervalMs?: number;
  /** Bodies waiting for a commit are bounded; beyond this the oldest are dropped (their row becomes 'error'). */
  maxPendingBodyBytes?: number;
  /** Same for exchange rows waiting for a commit (only reached when storage keeps failing). */
  maxPendingExchanges?: number;
}

/** A body that was dropped from memory because storage kept failing. */
interface DroppedBody { exchangeId: string; reason: string }

export class StorageWriter {
  private readonly opts: Required<Omit<WriterOptions, 'openDb'>> & { openDb: () => Promise<Db> };
  private exchanges = new Map<string, Exchange>();
  private bodies = new Map<string, BodyRecord>();
  private recordings = new Map<string, Recording>();
  private sockets = new Map<string, WebSocketConnection>();
  private frames: WebSocketFrameRecord[] = [];
  private pendingFrameBytes = 0;
  private pendingBodyBytes = 0;
  private dropped = new Map<string, DroppedBody>();
  /** Bumped by clearAll: a batch taken before a clear must never be written or restored after it. */
  private epoch = 0;
  private flushQueued = false;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private db: Promise<Db> | undefined;
  private bodyBytes: number | undefined;
  private lastRetentionAt = Number.NEGATIVE_INFINITY;

  constructor(opts: WriterOptions) {
    this.opts = {
      now: () => Date.now(),
      openDb,
      flushIntervalMs: 100,
      maxBatch: 200,
      retentionIntervalMs: 10 * 60 * 1000,
      maxPendingBodyBytes: 64 * 1024 * 1024,
      maxPendingExchanges: 20_000,
      ...opts,
    };
  }

  get pendingCount(): number {
    return this.exchanges.size + this.bodies.size + this.recordings.size + this.sockets.size + this.frames.length;
  }

  putExchange(exchange: Exchange): void {
    this.exchanges.set(exchange.id, this.withoutDroppedBodies(exchange));
    this.enforcePendingCaps();
    this.schedule();
  }

  putBody(body: BodyRecord): void {
    this.setBody(body);
    this.enforcePendingCaps();
    this.schedule();
  }

  putRecording(recording: Recording): void {
    this.recordings.set(recording.id, { ...recording });
    this.schedule();
  }

  putWebSocket(connection: WebSocketConnection, frame?: WebSocketFrameRecord): void {
    this.sockets.set(connection.id, connection);
    if (frame) this.addFrame(frame);
    this.limitSockets();
    this.schedule();
  }

  private limitSockets(): void {
    while (this.sockets.size > MAX_PENDING_SOCKETS) {
      const id = this.sockets.keys().next().value;
      if (id === undefined) break;
      this.sockets.delete(id);
    }
  }

  private addFrame(frame: WebSocketFrameRecord): void {
    let bytes = frame.payload?.byteLength ?? 0;
    if (this.pendingFrameBytes + bytes > Math.min(MAX_PENDING_FRAME_BYTES, this.opts.getSettings().bodyBudgetBytes)) {
      frame = withoutWebSocketPayload(frame, 'budget');
      bytes = 0;
    }
    this.frames.push(frame);
    this.pendingFrameBytes += bytes;
    if (this.frames.length > MAX_PENDING_FRAMES) {
      this.pendingFrameBytes -= this.frames.shift()?.payload?.byteLength ?? 0;
    }
  }

  /** Commit everything queued so far. Calls are serialized. */
  flush(): Promise<void> {
    const epoch = this.epoch;
    return this.enqueue(() => this.doFlushIfCurrent(epoch));
  }

  /**
   * Drop all captured data (exchanges, bodies, ended recordings). Repeater data is untouched.
   * Everything queued or in flight BEFORE this call is discarded: the epoch keeps a failed in-flight batch
   * from putting its rows back. Items queued after the call survive and are written afterwards.
   */
  clearAll(): Promise<void> {
    this.epoch++;
    this.exchanges.clear();
    this.clearBodies();
    this.sockets.clear();
    this.frames = [];
    this.pendingFrameBytes = 0;
    this.dropped.clear();
    this.recordings = new Map([...this.recordings].filter(([, r]) => r.endedAt === undefined));
    return this.enqueue(async () => {
      this.cancelTimer();
      await this.withDb(async db => {
        const tx = db.transaction(HISTORY_WRITE_STORES, 'readwrite');
        await Promise.all([
          tx.objectStore('exchanges').clear(), tx.objectStore('bodies').clear(),
          tx.objectStore('wsConnections').clear(), tx.objectStore('wsFrames').clear(),
        ]);
        let cursor = await tx.objectStore('recordings').openCursor();
        while (cursor) {
          if (cursor.value.endedAt !== undefined) await cursor.delete();
          cursor = await cursor.continue();
        }
        await tx.objectStore('meta').put({ key: BODY_BYTES_META_KEY, value: 0 });
        await tx.objectStore('meta').delete(WS_BYTES_KEY);
        await tx.done;
      });
      this.bodyBytes = 0;
      this.opts.broadcast({ type: 'cleared' });
      if (this.pendingCount) this.schedule();
    });
  }

  /** Flush and release the cached connection (tests, shutdown). */
  async close(): Promise<void> {
    try { await this.flush(); } catch { /* nothing more to do */ }
    this.cancelTimer();
    const db = this.db;
    this.db = undefined;
    this.bodyBytes = undefined;
    try { if (db) (await db).close(); } catch { /* never opened */ }
  }

  /** Total bytes of stored bodies (the figure the LRU cap is enforced against). */
  async getBodyBytes(): Promise<number> {
    await this.flush();
    return this.withDb(db => this.loadBodyBytes(db));
  }

  /** Delete exchanges older than metadataRetentionDays. Throttled unless forced. */
  sweepRetention(force = false): Promise<void> {
    return this.enqueue(() => this.doRetention(force));
  }

  interruptOpenSockets(at: number): Promise<void> {
    return this.enqueue(() => this.withDb(async db => {
      const tx = db.transaction('wsConnections', 'readwrite');
      let changed = false;
      let cursor = await tx.store.openCursor();
      while (cursor) {
        if (cursor.value.endedAt === undefined) {
          await cursor.update({ ...cursor.value, status: 'interrupted', endedAt: at });
          changed = true;
        }
        cursor = await cursor.continue();
      }
      await tx.done;
      if (changed) this.opts.broadcast({ type: 'websocket-changed' });
    }));
  }

  /**
   * After an unclean end (service worker restart): rows of the recording that never finished become
   * 'incomplete' and pending bodies become 'error'.
   */
  finalizeRecording(recordingId: string, reason: string): Promise<void> {
    return this.enqueue(async () => {
      await this.doFlush();
      const changed: Exchange[] = [];
      await this.withDb(async db => {
        const tx = db.transaction('exchanges', 'readwrite');
        const index = tx.store.index('by-recording');
        let cursor = await index.openCursor(IDBKeyRange.only(recordingId));
        while (cursor) {
          const ex = cursor.value;
          const pending = ex.requestBody.state === 'pending' || ex.responseBody.state === 'pending';
          if (ex.kind === 'exchange' && (ex.endedAt === undefined || pending)) {
            const next: Exchange = { ...ex, flags: ex.flags.includes('incomplete') ? ex.flags : [...ex.flags, 'incomplete'],
              endedAt: ex.endedAt ?? this.opts.now() };
            if (ex.requestBody.state === 'pending') next.requestBody = { ...ex.requestBody, state: 'error', reason };
            if (ex.responseBody.state === 'pending') next.responseBody = { ...ex.responseBody, state: 'error', reason };
            await cursor.update(next);
            changed.push(next);
          }
          cursor = await cursor.continue();
        }
        await tx.done;
      });
      for (const ex of changed) this.opts.broadcast({ type: 'exchange', id: ex.id, summary: toSummary(ex) });
    });
  }

  // ---- internals --------------------------------------------------------

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Timer / batch triggered flush. At most one is queued at a time, however many items arrive. */
  private requestFlush(): void {
    if (this.flushQueued) return;
    this.flushQueued = true;
    const epoch = this.epoch;
    void this.enqueue(async () => {
      this.flushQueued = false;
      await this.doFlushIfCurrent(epoch);
    }).catch(() => undefined);
  }

  private schedule(): void {
    // While storage is failing only the (backed off) timer retries: no flush per incoming item.
    if (this.failures === 0 && this.pendingCount >= this.opts.maxBatch) {
      this.cancelTimer();
      this.requestFlush();
      return;
    }
    if (this.timer === undefined) this.armTimer(this.retryDelay());
  }

  private retryDelay(): number {
    if (this.failures === 0) return this.opts.flushIntervalMs;
    return Math.min(MAX_BACKOFF_MS, this.opts.flushIntervalMs * 2 ** this.failures);
  }

  private armTimer(delay: number): void {
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.requestFlush();
    }, delay);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  // ---- pending memory bookkeeping ------------------------------------------

  private setBody(body: BodyRecord): void {
    this.pendingBodyBytes += body.size - (this.bodies.get(body.id)?.size ?? 0);
    this.bodies.set(body.id, body);
  }

  private clearBodies(): void {
    this.bodies.clear();
    this.pendingBodyBytes = 0;
  }

  /** Rows pointing at a body that was dropped from memory must not claim it is captured. */
  private withoutDroppedBodies(row: Exchange): Exchange {
    if (!this.dropped.size) return row;
    let next = row;
    for (const part of ['requestBody', 'responseBody'] as const) {
      const info = next[part];
      const drop = info.bodyId ? this.dropped.get(info.bodyId) : undefined;
      if (drop && info.state === 'captured') {
        const { bodyId: _gone, ...rest } = info;
        next = { ...next, [part]: { ...rest, state: 'error', reason: drop.reason } };
      }
    }
    return next;
  }

  /** Persistent write failure must not grow memory without bound. */
  private enforcePendingCaps(): void {
    if (this.pendingBodyBytes > this.opts.maxPendingBodyBytes) {
      for (const [id, body] of this.bodies) {
        if (this.pendingBodyBytes <= this.opts.maxPendingBodyBytes) break;
        this.bodies.delete(id);
        this.pendingBodyBytes -= body.size;
        this.dropped.set(id, { exchangeId: body.exchangeId, reason: DROPPED_BODY_REASON });
        const row = this.exchanges.get(body.exchangeId);
        if (row) this.exchanges.set(row.id, this.withoutDroppedBodies(row));
      }
      while (this.dropped.size > MAX_DROPPED_REMEMBERED) {
        const oldest = this.dropped.keys().next().value;
        if (oldest === undefined) break;
        this.dropped.delete(oldest);
      }
    }
    if (this.exchanges.size > this.opts.maxPendingExchanges) {
      for (const id of this.exchanges.keys()) {
        if (this.exchanges.size <= this.opts.maxPendingExchanges) break;
        this.exchanges.delete(id);
      }
    }
  }

  // ---- connection ---------------------------------------------------------

  private getDb(): Promise<Db> {
    if (!this.db) {
      const opening = this.opts.openDb();
      this.db = opening;
      // A failed open must not be cached forever.
      opening.catch(() => { if (this.db === opening) this.db = undefined; });
    }
    return this.db;
  }

  /** Runs `job` on the cached connection; reopens once if the browser closed it (versionchange etc.). */
  private async withDb<T>(job: (db: Db) => Promise<T>): Promise<T> {
    try {
      return await job(await this.getDb());
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
      this.db = undefined;
      this.bodyBytes = undefined;
      return job(await this.getDb());
    }
  }

  private async loadBodyBytes(db: Db): Promise<number> {
    if (this.bodyBytes === undefined) {
      const record = await db.get('meta', BODY_BYTES_META_KEY);
      this.bodyBytes = typeof record?.value === 'number' ? record.value : 0;
    }
    return this.bodyBytes;
  }

  // ---- flush --------------------------------------------------------------

  /**
   * A flush queued before a clearAll must not take items that were put after it (the clear would wipe them
   * right after they were written). Those are flushed by the schedule() at the end of the clear job.
   */
  private async doFlushIfCurrent(queuedAtEpoch: number): Promise<void> {
    if (queuedAtEpoch !== this.epoch) return;
    await this.doFlush();
  }

  private async doFlush(): Promise<void> {
    this.cancelTimer();
    if (!this.pendingCount) return;
    const epoch = this.epoch;
    const exchanges = this.exchanges;
    const bodies = this.bodies;
    const recordings = this.recordings;
    const sockets = this.sockets;
    const frames = this.frames;
    const batchBodyBytes = this.pendingBodyBytes;
    this.exchanges = new Map();
    this.bodies = new Map();
    this.recordings = new Map();
    this.sockets = new Map();
    this.frames = [];
    this.pendingFrameBytes = 0;
    this.pendingBodyBytes = 0;

    let committed: Exchange[];
    try {
      try {
        committed = await this.writeBatch(exchanges, bodies, recordings, sockets, frames);
      } catch (error) {
        if (!isQuotaError(error)) throw error;
        // The browser refused the write for lack of space: make room by evicting stored bodies, then retry once.
        const evicted = await this.evictForQuota(batchBodyBytes);
        if (!evicted.length) throw error;
        this.broadcastExchanges(evicted);
        committed = await this.writeBatch(exchanges, bodies, recordings, sockets, frames);
      }
    } catch (error) {
      this.bodyBytes = undefined;
      // Keep data for the next attempt rather than dropping a batch silently, unless a clear happened meanwhile.
      if (epoch === this.epoch) {
        for (const [id, ex] of exchanges) if (!this.exchanges.has(id)) this.exchanges.set(id, this.withoutDroppedBodies(ex));
        for (const [id, body] of bodies) if (!this.bodies.has(id)) this.setBody(body);
        for (const [id, rec] of recordings) if (!this.recordings.has(id)) this.recordings.set(id, rec);
        this.sockets = new Map([...sockets, ...this.sockets]);
        this.limitSockets();
        const newerFrames = this.frames;
        this.frames = [];
        this.pendingFrameBytes = 0;
        for (const frame of [...frames, ...newerFrames].slice(-MAX_PENDING_FRAMES)) this.addFrame(frame);
        this.enforcePendingCaps();
      }
      this.failures++;
      if (this.pendingCount) this.armTimer(this.retryDelay());
      throw error;
    }
    this.failures = 0;
    this.broadcastExchanges(committed);
    await this.enforceLimits();
    await this.doRetention(false);
  }

  /** One transaction: bodies first, then the rows that point at them. Returns the rows that were written. */
  private async writeBatch(
    exchanges: Map<string, Exchange>, bodies: Map<string, BodyRecord>, recordings: Map<string, Recording>,
    sockets: Map<string, WebSocketConnection>, frames: WebSocketFrameRecord[],
  ): Promise<Exchange[]> {
    const committed: Exchange[] = [];
    await this.withDb(async db => {
      committed.length = 0;
      let bytes = await this.loadBodyBytes(db);
      const tx = db.transaction(HISTORY_WRITE_STORES, 'readwrite');
      const bodyStore = tx.objectStore('bodies');
      for (const body of bodies.values()) {
        const old = await bodyStore.get(body.id);
        bytes += body.size - (old?.size ?? 0);
        await bodyStore.put(body);
      }
      for (const ex of exchanges.values()) {
        let row = this.withoutDroppedBodies(ex);
        // A body evicted by an earlier LRU pass must not come back as 'captured' on a late upsert.
        for (const part of ['requestBody', 'responseBody'] as const) {
          const info = row[part];
          if (info.state === 'captured' && info.bodyId && !(await bodyStore.getKey(info.bodyId))) {
            const { bodyId: _gone, ...rest } = info;
            row = { ...row, [part]: { ...rest, state: 'evicted-lru', reason: 'body is no longer stored' } };
          }
        }
        await tx.objectStore('exchanges').put(row);
        committed.push(row);
      }
      for (const recording of recordings.values()) await tx.objectStore('recordings').put(recording);
      const settings = this.opts.getSettings();
      const wsChanged = sockets.size > 0 && await writeWebSocketJournal(
        tx, sockets, frames, this.opts.now() - settings.metadataRetentionDays * DAY_MS, settings.maxBodyStoreBytes,
      );
      await tx.objectStore('meta').put({ key: BODY_BYTES_META_KEY, value: bytes });
      await tx.done;
      this.bodyBytes = bytes;
      if (wsChanged) this.opts.broadcast({ type: 'websocket-changed' });
    });
    return committed;
  }

  private broadcastExchanges(rows: Exchange[]): void {
    for (const ex of rows) this.opts.broadcast({ type: 'exchange', id: ex.id, summary: toSummary(ex) });
  }

  /** Delete least-recently-used bodies until `targetBytes` remain. Returns the exchanges that were marked. */
  private async evictBodies(db: Db, targetBytes: number): Promise<Exchange[]> {
    let bytes = await this.loadBodyBytes(db);
    if (bytes <= targetBytes) return [];
    const updated = new Map<string, Exchange>();
    const tx = db.transaction(['bodies', 'exchanges', 'meta'], 'readwrite');
    let cursor = await tx.objectStore('bodies').index('by-lastAccessed').openCursor();
    while (cursor && bytes > targetBytes) {
      const body = cursor.value;
      bytes -= body.size;
      await cursor.delete();
      const ex = updated.get(body.exchangeId) ?? await tx.objectStore('exchanges').get(body.exchangeId);
      if (ex) {
        const next = markEvicted(ex, body.id);
        updated.set(ex.id, next);
        await tx.objectStore('exchanges').put(next);
      }
      cursor = await cursor.continue();
    }
    await tx.objectStore('meta').put({ key: BODY_BYTES_META_KEY, value: Math.max(0, bytes) });
    await tx.done;
    this.bodyBytes = Math.max(0, bytes);
    return [...updated.values()];
  }

  private async evictForQuota(batchBytes: number): Promise<Exchange[]> {
    try {
      return await this.withDb(async db => {
        const bytes = await this.loadBodyBytes(db);
        const free = Math.max(batchBytes, Math.ceil(bytes * QUOTA_EVICT_SHARE));
        return this.evictBodies(db, Math.max(0, bytes - free));
      });
    } catch {
      return []; // the caller rethrows the original quota error
    }
  }

  private async enforceLimits(): Promise<void> {
    const settings = this.opts.getSettings();
    let updated: Exchange[] = [];
    const removedIds: string[] = [];
    await this.withDb(async db => {
      const socketBytes = (await db.get('meta', WS_BYTES_KEY))?.value;
      updated = await this.evictBodies(db, Math.max(0, settings.maxBodyStoreBytes - (typeof socketBytes === 'number' ? socketBytes : 0)));
      let excess = (await db.count('exchanges')) - settings.maxExchanges;
      while (excess > 0) {
        const ids = await this.deleteOldest(db, Math.min(excess, DELETE_CHUNK));
        if (!ids.length) break;
        removedIds.push(...ids);
        excess -= ids.length;
      }
    });
    const removed = new Set(removedIds);
    this.broadcastExchanges(updated.filter(ex => !removed.has(ex.id)));
    if (removedIds.length) this.opts.broadcast({ type: 'exchanges-removed', ids: removedIds });
  }

  /** Delete the `count` oldest exchanges (by startedAt) with their bodies. */
  private async deleteOldest(db: Db, count: number): Promise<string[]> {
    const tx = db.transaction(['exchanges', 'bodies', 'meta'], 'readwrite');
    const ids: string[] = [];
    let cursor = await tx.objectStore('exchanges').index('by-startedAt').openKeyCursor();
    while (cursor && ids.length < count) {
      ids.push(cursor.primaryKey);
      cursor = await cursor.continue();
    }
    const freed = await this.deleteWithBodies(tx, ids);
    const bytes = await this.adjustBodyBytes(tx, -freed);
    await tx.done;
    this.bodyBytes = bytes; // the cache follows the store only once the transaction committed
    return ids;
  }

  private async deleteWithBodies(
    tx: PruneTx,
    ids: string[],
  ): Promise<number> {
    let freed = 0;
    for (const id of ids) {
      let cursor = await tx.objectStore('bodies').index('by-exchange').openCursor(IDBKeyRange.only(id));
      while (cursor) {
        freed += cursor.value.size;
        await cursor.delete();
        cursor = await cursor.continue();
      }
      await tx.objectStore('exchanges').delete(id);
    }
    return freed;
  }

  /** Writes the new total to the store and returns it. The in-memory cache is updated by the caller after commit. */
  private async adjustBodyBytes(tx: PruneTx, delta: number): Promise<number> {
    const bytes = Math.max(0, (this.bodyBytes ?? 0) + delta);
    if (delta) await tx.objectStore('meta').put({ key: BODY_BYTES_META_KEY, value: bytes });
    return bytes;
  }

  /**
   * Intruder retention: finished attacks older than the metadata cutoff are deleted, and beyond the newest
   * MAX_KEPT_INTRUDER_ATTACKS finished ones the rest go too, so result previews cannot grow IndexedDB without bound.
   * Running / paused attacks are never touched.
   */
  private async pruneIntruder(db: Db, cutoff: number): Promise<void> {
    const attacks = await db.getAllFromIndex('intruderAttacks', 'by-createdAt');
    const finished = attacks.filter(a => a.status !== 'running' && a.status !== 'paused').sort((a, b) => b.createdAt - a.createdAt);
    const doomed = finished.filter((a, i) => a.createdAt < cutoff || i >= MAX_KEPT_INTRUDER_ATTACKS).map(a => a.id);
    for (const attackId of doomed) {
      const tx = db.transaction(['intruderAttacks', 'intruderResults'], 'readwrite');
      await tx.objectStore('intruderAttacks').delete(attackId);
      let cursor = await tx.objectStore('intruderResults').index('by-attack').openCursor(attackId);
      while (cursor) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
      await tx.done;
    }
  }

  private async doRetention(force: boolean): Promise<void> {
    const now = this.opts.now();
    if (!force && now - this.lastRetentionAt < this.opts.retentionIntervalMs) return;
    this.lastRetentionAt = now;
    const cutoff = now - this.opts.getSettings().metadataRetentionDays * DAY_MS;
    const removed: string[] = [];
    await this.withDb(async db => {
      await this.loadBodyBytes(db);
      for (;;) {
        const tx = db.transaction(['exchanges', 'bodies', 'meta'], 'readwrite');
        const ids: string[] = [];
        let cursor = await tx.objectStore('exchanges').index('by-startedAt')
          .openKeyCursor(IDBKeyRange.upperBound(cutoff, true));
        while (cursor && ids.length < DELETE_CHUNK) {
          ids.push(cursor.primaryKey);
          cursor = await cursor.continue();
        }
        const freed = await this.deleteWithBodies(tx, ids);
        const bytes = await this.adjustBodyBytes(tx, -freed);
        await tx.done;
        this.bodyBytes = bytes;
        removed.push(...ids);
        if (ids.length < DELETE_CHUNK) break;
      }
      const tx = db.transaction('recordings', 'readwrite');
      let cursor = await tx.store.openCursor();
      while (cursor) {
        const r = cursor.value;
        if (r.endedAt !== undefined && r.endedAt < cutoff) await cursor.delete();
        cursor = await cursor.continue();
      }
      await tx.done;
      const journalTx = db.transaction(HISTORY_WRITE_STORES, 'readwrite');
      const wsChanged = await writeWebSocketJournal(journalTx, new Map(), [], cutoff, this.opts.getSettings().maxBodyStoreBytes);
      await journalTx.done;
      if (wsChanged) this.opts.broadcast({ type: 'websocket-changed' });
      await this.pruneIntruder(db, cutoff);
    });
    if (removed.length) this.opts.broadcast({ type: 'exchanges-removed', ids: removed });
  }
}

function markEvicted(ex: Exchange, bodyId: string): Exchange {
  const next = { ...ex };
  for (const part of ['requestBody', 'responseBody'] as const) {
    const info = next[part];
    if (info.bodyId === bodyId) {
      const { bodyId: _gone, ...rest } = info;
      next[part] = { ...rest, state: 'evicted-lru', reason: 'evicted by the body storage cap (LRU)' };
    }
  }
  return next;
}
