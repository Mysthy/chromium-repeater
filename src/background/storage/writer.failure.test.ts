import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DB_NAME, getBody, getExchange, listExchangesPage, openDb } from '../../shared/db';
import type { PortMessage } from '../../shared/messages';
import type { BodyRecord, Exchange } from '../../shared/model';
import { mergeSettings, type Settings } from '../../shared/settings';
import { exchange } from '../../test/exchange';
import { DROPPED_BODY_REASON, StorageWriter, type WriterOptions } from './writer';

const NOW = 100 * 24 * 60 * 60 * 1000;

let writers: StorageWriter[] = [];
let messages: PortMessage[] = [];

function makeWriter(settings: Partial<Settings> = {}, opts: Partial<WriterOptions> = {}) {
  const merged = { ...mergeSettings({}), ...settings };
  const writer = new StorageWriter({
    getSettings: () => merged, broadcast: m => messages.push(m), now: () => NOW,
    flushIntervalMs: 20, maxBatch: 200, ...opts,
  });
  writers.push(writer);
  return writer;
}
const ex = (id: string, over: Partial<Exchange> = {}): Exchange =>
  exchange({ id, requestId: id, startedAt: NOW - 1000, lastAccessedAt: NOW - 1000, ...over });
const body = (id: string, exchangeId: string, size: number, lastAccessedAt = NOW - 1000): BodyRecord =>
  ({ id, exchangeId, part: 'response', data: new Uint8Array(size).fill(7), size, createdAt: lastAccessedAt, lastAccessedAt });
const captured = (bodyId: string, size: number): Pick<Exchange, 'responseBody'> =>
  ({ responseBody: { state: 'captured', size, bodyId } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ids = async () => (await listExchangesPage({ limit: 1000 })).map(s => s.id).sort();

beforeEach(async () => {
  for (const w of writers) await w.close();
  writers = [];
  messages = [];
  await deleteDB(DB_NAME);
});
afterEach(async () => {
  for (const w of writers) await w.close();
  writers = [];
});

describe('StorageWriter: persistent write failure', () => {
  it('queues a single flush, backs off, bounds pending memory and degrades dropped bodies to error', async () => {
    let failing = true;
    let opens = 0;
    const writer = makeWriter({}, {
      flushIntervalMs: 10, maxBatch: 3, maxPendingBodyBytes: 1000,
      openDb: async () => { opens++; if (failing) throw new Error('disk gone'); return openDb(); },
    });
    for (let i = 0; i < 100; i++) {
      writer.putExchange(ex(`e${i}`, { startedAt: NOW - 1000 + i, ...captured(`b${i}`, 100) }));
      writer.putBody(body(`b${i}`, `e${i}`, 100));
    }
    // 200 items arrived while the batch threshold was exceeded the whole time: still ONE queued flush, not 200.
    await sleep(5);
    expect(opens).toBeLessThanOrEqual(2);
    // Retries are exponentially spaced: 10 ms, 20 ms, 40 ms, 80 ms ... far fewer than one per interval.
    await sleep(150);
    expect(opens).toBeLessThanOrEqual(6);
    // Memory stays bounded: only the newest ~10 bodies of 100 bytes are retained.
    const pendingBodies = (writer as unknown as { bodies: Map<string, BodyRecord> }).bodies;
    const total = [...pendingBodies.values()].reduce((n, b) => n + b.size, 0);
    expect(total).toBeLessThanOrEqual(1000);
    expect(pendingBodies.has('b99')).toBe(true);
    expect(pendingBodies.has('b0')).toBe(false);

    failing = false;
    await writer.flush();
    expect(await ids()).toHaveLength(100);
    const first = (await getExchange('e0'))!;
    expect(first.responseBody).toMatchObject({ state: 'error', reason: DROPPED_BODY_REASON });
    expect(first.responseBody.bodyId).toBeUndefined();
    expect(await getBody('b0')).toBeUndefined();
    expect((await getExchange('e99'))!.responseBody.state).toBe('captured');
    expect(await getBody('b99')).toBeDefined();
  });

  it('a row upserted after its body was dropped cannot claim the body is captured', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000, maxPendingBodyBytes: 100 });
    writer.putBody(body('big', 'a', 90));
    writer.putBody(body('other', 'z', 90)); // exceeds the cap: the oldest pending body ('big') is dropped
    writer.putExchange(ex('a', captured('big', 90))); // the upsert that points at it arrives afterwards
    await writer.flush();
    expect((await getExchange('a'))!.responseBody).toMatchObject({ state: 'error', reason: DROPPED_BODY_REASON });
    expect(await getBody('big')).toBeUndefined();
    expect(await getBody('other')).toBeDefined();
    const last = messages.filter(m => m.type === 'exchange' && m.id === 'a').at(-1) as Extract<PortMessage, { type: 'exchange' }>;
    expect(last.summary.responseBodyState).toBe('error');
  });

  it('keeps retrying with backoff on its own and recovers without losing the batch', async () => {
    let failures = 2;
    const writer = makeWriter({}, {
      flushIntervalMs: 10,
      openDb: async () => { if (failures-- > 0) throw new Error('transient'); return openDb(); },
    });
    writer.putExchange(ex('a'));
    await waitUntil(async () => { expect(await ids()).toEqual(['a']); });
  });
});

async function waitUntil(check: () => Promise<void>, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try { await check(); return; } catch (error) {
      if (Date.now() > until) throw error;
      await sleep(15);
    }
  }
}

describe('StorageWriter: QuotaExceededError', () => {
  it('evicts least-recently-used bodies and retries the batch', async () => {
    let quotaFailures = 0;
    const writer = makeWriter({ maxBodyStoreBytes: 10_000 }, {
      flushIntervalMs: 60_000,
      openDb: async () => {
        const db = await openDb();
        return new Proxy(db, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;
            if (prop === 'transaction') {
              return (stores: string | string[], ...rest: unknown[]) => {
                // Only the write batch (which also touches 'recordings') hits the full disk.
                if (quotaFailures > 0 && Array.isArray(stores) && stores.includes('recordings')) {
                  quotaFailures--;
                  throw new DOMException('disk is full', 'QuotaExceededError');
                }
                return (value as (...a: unknown[]) => unknown).call(target, stores, ...rest);
              };
            }
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    });
    writer.putExchange(ex('old1', captured('o1', 400)));
    writer.putBody(body('o1', 'old1', 400, NOW - 500));
    writer.putExchange(ex('old2', captured('o2', 400)));
    writer.putBody(body('o2', 'old2', 400, NOW - 100));
    await writer.flush();
    expect(await writer.getBodyBytes()).toBe(800);

    quotaFailures = 1;
    writer.putExchange(ex('fresh', captured('f', 300)));
    writer.putBody(body('f', 'fresh', 300, NOW));
    await writer.flush();

    expect(await getExchange('fresh')).toBeDefined();
    expect(await getBody('f')).toBeDefined();
    expect(await getBody('o1')).toBeUndefined(); // least recently used went first
    expect((await getExchange('old1'))!.responseBody.state).toBe('evicted-lru');
    const last = messages.filter(m => m.type === 'exchange' && m.id === 'old1').at(-1) as Extract<PortMessage, { type: 'exchange' }>;
    expect(last.summary.responseBodyState).toBe('evicted-lru');
    expect(await writer.getBodyBytes()).toBeLessThanOrEqual(10_000);
  });

  it('with nothing to evict the quota error surfaces and the batch is kept', async () => {
    let quotaFailures = 1;
    const writer = makeWriter({}, {
      flushIntervalMs: 60_000,
      openDb: async () => {
        const db = await openDb();
        return new Proxy(db, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown;
            if (prop === 'transaction') {
              return (stores: string | string[], ...rest: unknown[]) => {
                if (quotaFailures > 0 && Array.isArray(stores) && stores.includes('recordings')) {
                  quotaFailures--;
                  throw new DOMException('disk is full', 'QuotaExceededError');
                }
                return (value as (...a: unknown[]) => unknown).call(target, stores, ...rest);
              };
            }
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    });
    writer.putExchange(ex('a'));
    await expect(writer.flush()).rejects.toMatchObject({ name: 'QuotaExceededError' });
    await writer.flush();
    expect(await ids()).toEqual(['a']);
  });
});

describe('StorageWriter: clearAll epoch', () => {
  it('a failed in-flight batch does not put its rows back after a clear, and later items survive', async () => {
    let release!: (error?: Error) => void;
    let calls = 0;
    const writer = makeWriter({}, {
      flushIntervalMs: 60_000,
      openDb: async () => {
        calls++;
        if (calls === 1) await new Promise<void>((_, reject) => { release = (e = new Error('boom')) => reject(e); });
        return openDb();
      },
    });
    writer.putExchange(ex('before'));
    const inFlight = writer.flush(); // takes 'before' and waits for the connection
    await sleep(5);
    const clearing = writer.clearAll();
    writer.putExchange(ex('after')); // queued after the clear call: must survive it
    release(); // the in-flight batch fails now
    await expect(inFlight).rejects.toThrow('boom');
    await clearing;
    await writer.flush();
    expect(await ids()).toEqual(['after']);
  });

  it('a flush queued before the clear does not write items put after it and then lose them', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000 });
    writer.putExchange(ex('x'));
    const earlier = writer.flush(); // queued, not yet running
    const clearing = writer.clearAll();
    writer.putExchange(ex('y'));
    await Promise.all([earlier, clearing]);
    await writer.flush();
    expect(await ids()).toEqual(['y']);
  });
});

describe('StorageWriter: body byte cache', () => {
  it('is updated only after the transaction commits', async () => {
    const writer = makeWriter({ metadataRetentionDays: 30 }, { flushIntervalMs: 60_000, retentionIntervalMs: 0 });
    writer.putExchange(ex('old', { startedAt: NOW - 40 * 24 * 60 * 60 * 1000, ...captured('bo', 50) }));
    writer.putBody(body('bo', 'old', 50, NOW - 40 * 24 * 60 * 60 * 1000));
    await writer.flush(); // the retention pass in the same flush removes it again
    expect(await writer.getBodyBytes()).toBe(0);
    expect((writer as unknown as { bodyBytes: number | undefined }).bodyBytes).toBe(0);
  });
});
