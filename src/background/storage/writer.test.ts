import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DB_NAME, getBody, getExchange, listExchangesPage, listRecordings, openDb, putRepeaterTab } from '../../shared/db';
import type { PortMessage } from '../../shared/messages';
import type { BodyRecord, Exchange } from '../../shared/model';
import { mergeSettings, type Settings } from '../../shared/settings';
import { exchange } from '../../test/exchange';
import { StorageWriter, type WriterOptions } from './writer';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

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
const body = (id: string, exchangeId: string, size: number, lastAccessedAt = NOW - 1000, part: 'request' | 'response' = 'response'): BodyRecord =>
  ({ id, exchangeId, part, data: new Uint8Array(size).fill(7), size, createdAt: lastAccessedAt, lastAccessedAt });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ids = async () => (await listExchangesPage({ limit: 1000 })).map(s => s.id).sort();
const exchangeEvents = () => messages.filter(m => m.type === 'exchange') as Extract<PortMessage, { type: 'exchange' }>[];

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

describe('StorageWriter batching', () => {
  it('commits after the flush interval and only then broadcasts {id, summary}', async () => {
    const writer = makeWriter();
    writer.putExchange(ex('a'));
    writer.putExchange(ex('b'));
    expect(await getExchange('a')).toBeUndefined();
    expect(messages).toEqual([]);
    await sleep(120);
    expect(await ids()).toEqual(['a', 'b']);
    const events = exchangeEvents();
    expect(events.map(e => e.id).sort()).toEqual(['a', 'b']);
    expect(Object.keys(events[0]).sort()).toEqual(['id', 'summary', 'type']);
    expect(events[0].summary).toMatchObject({ id: events[0].id, method: 'GET', responseBodyState: 'none' });
    expect(events[0].summary).not.toHaveProperty('requestHeaders');
  });

  it('flushes immediately when maxBatch items are queued', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000, maxBatch: 3 });
    writer.putExchange(ex('a'));
    writer.putExchange(ex('b'));
    writer.putExchange(ex('c'));
    await writer.flush();
    expect(await ids()).toEqual(['a', 'b', 'c']);
  });

  it('coalesces repeated upserts of one exchange (last wins)', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000 });
    writer.putExchange(ex('a', { status: 200 }));
    writer.putExchange(ex('a', { status: 404 }));
    await writer.flush();
    expect((await getExchange('a'))!.status).toBe(404);
    expect(exchangeEvents()).toHaveLength(1);
  });

  it('flush with nothing queued is a no-op; recordings are persisted', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000 });
    await writer.flush();
    writer.putRecording({ id: 'r', tabId: 1, source: 'cdp', startedAt: 1 });
    await writer.flush();
    expect(await listRecordings()).toEqual([{ id: 'r', tabId: 1, source: 'cdp', startedAt: 1 }]);
  });
});

describe('StorageWriter bodies and LRU', () => {
  it('stores bodies as BodyRecord with Uint8Array data and tracks total bytes', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000 });
    writer.putExchange(ex('a', { responseBody: { state: 'captured', size: 5, bodyId: 'b1' } }));
    writer.putBody(body('b1', 'a', 5));
    await writer.flush();
    const stored = await getBody('b1');
    expect(stored!.data).toBeInstanceOf(Uint8Array);
    expect(stored!.data).toHaveLength(5);
    expect(await writer.getBodyBytes()).toBe(5);
    writer.putBody(body('b1', 'a', 8)); // overwrite adjusts, does not add
    await writer.flush();
    expect(await writer.getBodyBytes()).toBe(8);
  });

  it('evicts least-recently-used bodies first and marks the exchange evicted-lru', async () => {
    const writer = makeWriter({ maxBodyStoreBytes: 1000 }, { flushIntervalMs: 60_000 });
    for (const [i, n] of [[1, 'a'], [2, 'b'], [3, 'c']] as const) {
      writer.putExchange(ex(n, { responseBody: { state: 'captured', size: 400, bodyId: `body-${n}` } }));
      writer.putBody(body(`body-${n}`, n, 400, NOW - 1000 + i));
    }
    await writer.flush();
    expect(await getBody('body-a')).toBeUndefined();
    expect(await getBody('body-b')).toBeDefined();
    expect(await getBody('body-c')).toBeDefined();
    expect(await writer.getBodyBytes()).toBe(800);
    const a = (await getExchange('a'))!;
    expect(a.responseBody.state).toBe('evicted-lru');
    expect(a.responseBody.bodyId).toBeUndefined();
    expect((await getExchange('b'))!.responseBody.state).toBe('captured');
    const last = exchangeEvents().filter(e => e.id === 'a').at(-1)!;
    expect(last.summary.responseBodyState).toBe('evicted-lru');
  });

  it('a late upsert cannot resurrect an evicted body as captured', async () => {
    const writer = makeWriter({ maxBodyStoreBytes: 500 }, { flushIntervalMs: 60_000 });
    writer.putExchange(ex('a', { responseBody: { state: 'captured', size: 400, bodyId: 'body-a' } }));
    writer.putBody(body('body-a', 'a', 400, NOW - 10));
    writer.putExchange(ex('b', { responseBody: { state: 'captured', size: 400, bodyId: 'body-b' } }));
    writer.putBody(body('body-b', 'b', 400, NOW - 5));
    await writer.flush();
    expect(await getBody('body-a')).toBeUndefined();
    writer.putExchange(ex('a', { status: 201, responseBody: { state: 'captured', size: 400, bodyId: 'body-a' } }));
    await writer.flush();
    const a = (await getExchange('a'))!;
    expect(a.status).toBe(201);
    expect(a.responseBody.state).toBe('evicted-lru');
  });

  it('request bodies are evicted the same way', async () => {
    const writer = makeWriter({ maxBodyStoreBytes: 100 }, { flushIntervalMs: 60_000 });
    writer.putExchange(ex('a', { requestBody: { state: 'captured', size: 300, bodyId: 'rb' } }));
    writer.putBody(body('rb', 'a', 300, NOW - 5, 'request'));
    await writer.flush();
    expect((await getExchange('a'))!.requestBody.state).toBe('evicted-lru');
    expect(await writer.getBodyBytes()).toBe(0);
  });
});

describe('StorageWriter caps and retention', () => {
  it('maxExchanges removes the oldest exchanges with their bodies and broadcasts exchanges-removed', async () => {
    const writer = makeWriter({ maxExchanges: 3 }, { flushIntervalMs: 60_000 });
    for (let i = 1; i <= 5; i++) {
      writer.putExchange(ex(`e${i}`, { startedAt: NOW - 1000 + i, responseBody: { state: 'captured', size: 10, bodyId: `b${i}` } }));
      writer.putBody(body(`b${i}`, `e${i}`, 10, NOW - 1000 + i));
    }
    await writer.flush();
    expect(await ids()).toEqual(['e3', 'e4', 'e5']);
    expect(await getBody('b1')).toBeUndefined();
    expect(await getBody('b2')).toBeUndefined();
    expect(await getBody('b3')).toBeDefined();
    expect(await writer.getBodyBytes()).toBe(30);
    const removed = messages.filter(m => m.type === 'exchanges-removed') as Extract<PortMessage, { type: 'exchanges-removed' }>[];
    expect(removed.flatMap(m => m.ids).sort()).toEqual(['e1', 'e2']);
  });

  it('retention removes exchanges older than metadataRetentionDays (with bodies) and old ended recordings', async () => {
    const writer = makeWriter({ metadataRetentionDays: 30 }, { flushIntervalMs: 60_000, retentionIntervalMs: 0 });
    writer.putExchange(ex('old', { startedAt: NOW - 31 * DAY, responseBody: { state: 'captured', size: 10, bodyId: 'bo' } }));
    writer.putBody(body('bo', 'old', 10, NOW - 31 * DAY));
    writer.putExchange(ex('new', { startedAt: NOW - 29 * DAY }));
    writer.putRecording({ id: 'r-old', tabId: 1, source: 'cdp', startedAt: NOW - 40 * DAY, endedAt: NOW - 39 * DAY });
    writer.putRecording({ id: 'r-new', tabId: 1, source: 'cdp', startedAt: NOW - 1 * DAY });
    await writer.flush();
    expect(await ids()).toEqual(['new']);
    expect(await getBody('bo')).toBeUndefined();
    expect(await writer.getBodyBytes()).toBe(0);
    expect((await listRecordings()).map(r => r.id)).toEqual(['r-new']);
    expect(messages).toContainEqual({ type: 'exchanges-removed', ids: ['old'] });
  });

  it('retention is throttled after flushes but can be forced', async () => {
    const writer = makeWriter({ metadataRetentionDays: 30 }, { flushIntervalMs: 60_000, retentionIntervalMs: 10 * 60_000 });
    writer.putExchange(ex('x', { startedAt: NOW - 1000 }));
    await writer.flush(); // first run consumes the throttle window
    writer.putExchange(ex('stale', { startedAt: NOW - 50 * DAY }));
    await writer.flush();
    expect(await ids()).toEqual(['stale', 'x']);
    await writer.sweepRetention(true);
    expect(await ids()).toEqual(['x']);
  });
});

describe('StorageWriter clearAll and finalizeRecording', () => {
  it('clears exchanges and bodies, keeps repeater data and active recordings, broadcasts cleared', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000 });
    await putRepeaterTab({ id: 't', title: 'T', order: 0, raw: 'GET / HTTP/1.1', target: { scheme: 'https', host: 'a.test' }, createdAt: 1, updatedAt: 1 });
    writer.putRecording({ id: 'active', tabId: 1, source: 'cdp', startedAt: 1 });
    writer.putRecording({ id: 'ended', tabId: 2, source: 'cdp', startedAt: 1, endedAt: 2 });
    writer.putExchange(ex('a', { responseBody: { state: 'captured', size: 10, bodyId: 'b' } }));
    writer.putBody(body('b', 'a', 10));
    await writer.flush();
    writer.putExchange(ex('queued')); // not yet flushed: must be dropped too
    await writer.clearAll();
    expect(await ids()).toEqual([]);
    expect(await getBody('b')).toBeUndefined();
    expect(await writer.getBodyBytes()).toBe(0);
    expect((await listRecordings()).map(r => r.id)).toEqual(['active']);
    const db = await openDb();
    expect(await db.count('repeaterTabs')).toBe(1);
    db.close();
    expect(messages.at(-1)).toEqual({ type: 'cleared' });
  });

  it('finalizeRecording marks unfinished rows incomplete and pending bodies as errors', async () => {
    const writer = makeWriter({}, { flushIntervalMs: 60_000 });
    writer.putExchange(ex('open', { recordingId: 'R', endedAt: undefined, responseBody: { state: 'pending' } }));
    writer.putExchange(ex('done', { recordingId: 'R', endedAt: 5 }));
    writer.putExchange(ex('other', { recordingId: 'S', endedAt: undefined }));
    await writer.flush();
    await writer.finalizeRecording('R', 'service worker restarted');
    const open = (await getExchange('open'))!;
    expect(open.flags).toContain('incomplete');
    expect(open.endedAt).toBe(NOW);
    expect(open.responseBody).toMatchObject({ state: 'error', reason: 'service worker restarted' });
    expect((await getExchange('done'))!.flags).toEqual([]);
    expect((await getExchange('other'))!.flags).toEqual([]);
  });

  it('keeps a failed batch for the next attempt', async () => {
    let fail = true;
    const writer = makeWriter({}, { flushIntervalMs: 60_000, openDb: async () => {
      if (fail) { fail = false; throw new Error('boom'); }
      return openDb();
    } });
    writer.putExchange(ex('a'));
    await expect(writer.flush()).rejects.toThrow('boom');
    await writer.flush();
    expect(await ids()).toEqual(['a']);
  });
});
