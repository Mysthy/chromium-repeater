import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utf8Decode } from '../../core/bytes';
import { DB_NAME, openDb } from '../../shared/db';
import type { PortMessage } from '../../shared/messages';
import type { RepeaterRun } from '../../shared/model';
import { RepeaterCorrelator, type RepeaterWebRequestDetails } from './correlate';
import { RULE_ID_BASE, RuleIdAllocator } from './dnr';
import { CLEANUP_FAILED, readBodyLimited, RepeaterService, SWEEP_TIMEOUT_MS } from './service';

// Lets tests make the next run-result write fail (a full disk, a revoked IndexedDB, a value that cannot be cloned).
const storeFaults = vi.hoisted(() => ({ failNext: 0 }));
vi.mock('./store', async importOriginal => {
  const actual = await importOriginal<typeof import('./store')>();
  return {
    ...actual,
    updateRun: (...args: Parameters<typeof actual.updateRun>) => {
      if (storeFaults.failNext > 0) {
        storeFaults.failNext--;
        return Promise.reject(new DOMException('disk full', 'QuotaExceededError'));
      }
      return actual.updateRun(...args);
    },
  };
});

const EXT = 'ext-id';
const contains = vi.fn();
const isRegexSupported = vi.fn();
const updateSessionRules = vi.fn();
const getSessionRules = vi.fn();
const getPlatformInfo = vi.fn();
const fetchMock = vi.fn();
const broadcast = vi.fn<(m: PortMessage) => void>();
let correlator: RepeaterCorrelator;
let service: RepeaterService;
let maxBodyBytes = 5 * 1024 * 1024;

const target = { scheme: 'https', host: 'host.test' } as const;
const GET = 'GET /data?x=1 HTTP/1.1\r\nHost: host.test\r\nCookie: sid=1\r\nX-Test: yes\r\n\r\n';
const URL_ = 'https://host.test/data?x=1';
const send = (raw: string, tabId = 'editor') => service.send({ tabId, raw, target });
const wr = (over: Partial<RepeaterWebRequestDetails> = {}): RepeaterWebRequestDetails =>
  ({ requestId: 'r1', tabId: -1, method: 'GET', url: URL_, initiator: 'chrome-extension://' + EXT, ...over });
const getRun = async (id: string): Promise<RepeaterRun> => {
  const db = await openDb();
  try {
    const run = await db.get('repeaterRuns', id);
    if (!run) throw new Error('missing run ' + id);
    return run;
  } finally {
    db.close();
  }
};
const allRuns = async (): Promise<RepeaterRun[]> => {
  const db = await openDb();
  try {
    return await db.getAll('repeaterRuns');
  } finally {
    db.close();
  }
};
const statuses = () => broadcast.mock.calls.map(c => (c[0] as { status: string }).status);
const stream = (...parts: number[][]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const part of parts) controller.enqueue(Uint8Array.from(part));
    controller.close();
  },
});

beforeEach(async () => {
  vi.resetAllMocks();
  await deleteDB(DB_NAME);
  maxBodyBytes = 5 * 1024 * 1024;
  contains.mockResolvedValue(true);
  isRegexSupported.mockResolvedValue({ isSupported: true });
  updateSessionRules.mockResolvedValue(undefined);
  getSessionRules.mockResolvedValue([]);
  getPlatformInfo.mockResolvedValue({});
  storeFaults.failNext = 0;
  vi.stubGlobal('chrome', {
    runtime: { id: EXT, getPlatformInfo },
    permissions: { contains },
    declarativeNetRequest: { isRegexSupported, updateSessionRules, getSessionRules },
  });
  vi.stubGlobal('fetch', fetchMock);
  correlator = new RepeaterCorrelator(EXT);
  service = new RepeaterService({ correlator, getSettings: () => ({ maxBodyBytes }), broadcast });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('successful send', () => {
  it('saves a pending run before dispatch, installs the rule, fetches exactly as planned and removes the rule', async () => {
    const events: string[] = [];
    updateSessionRules.mockImplementation(async (o: { addRules?: unknown[]; removeRuleIds?: number[] }) => {
      events.push(o.addRules ? 'add-rule' : 'remove-rule');
    });
    let pendingAtDispatch: RepeaterRun[] = [];
    fetchMock.mockImplementation(async () => {
      events.push('fetch');
      pendingAtDispatch = await allRuns();
      correlator.onSendHeaders(wr({ requestHeaders: [{ name: 'Cookie', value: 'sid=1' }, { name: 'X-Test', value: 'yes' }] }));
      correlator.onHeadersReceived(wr({
        statusCode: 200, statusLine: 'HTTP/1.1 200 OK',
        responseHeaders: [{ name: 'Set-Cookie', value: 'a=1; HttpOnly' }, { name: 'Set-Cookie', value: 'b=2' }, { name: 'X-R', value: 'r' }],
      }));
      return new Response('hello', { status: 200, headers: { 'x-r': 'r' } });
    });
    const runId = await send(GET);
    await service.idle();

    expect(pendingAtDispatch.map(r => r.status)).toEqual(['pending']);
    expect(events).toEqual(['add-rule', 'fetch', 'remove-rule']);
    const [add, remove] = updateSessionRules.mock.calls.map(c => c[0]);
    expect(add.addRules).toHaveLength(1);
    const rule = add.addRules[0];
    expect(rule.id).toBeGreaterThanOrEqual(RULE_ID_BASE);
    expect(rule.condition).toMatchObject({
      tabIds: [-1], initiatorDomains: [EXT], requestMethods: ['get'], isUrlFilterCaseSensitive: true,
      regexFilter: '^https://host\\.test/data\\?x=1$',
    });
    expect(rule.action.requestHeaders).toEqual([
      { header: 'Cookie', operation: 'set', value: 'sid=1' }, { header: 'origin', operation: 'remove' },
    ]);
    expect(remove).toEqual({ removeRuleIds: [rule.id] });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL_);
    expect(init).toMatchObject({ method: 'GET', headers: [['X-Test', 'yes']], credentials: 'omit', redirect: 'manual', cache: 'no-store' });
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const run = await getRun(runId);
    expect(run).toMatchObject({
      status: 'completed', method: 'GET', url: URL_, tabId: 'editor', requestRaw: GET,
      reportedRequestHeaders: [{ name: 'Cookie', value: 'sid=1' }, { name: 'X-Test', value: 'yes' }],
      response: {
        status: 200, statusText: 'OK', headersSource: 'webRequest', bodyState: 'captured', setCookie: ['a=1; HttpOnly', 'b=2'],
        fetchType: 'default',
      },
    });
    expect(run.response?.headers).toEqual([
      { name: 'Set-Cookie', value: 'a=1; HttpOnly' }, { name: 'Set-Cookie', value: 'b=2' }, { name: 'X-R', value: 'r' },
    ]);
    expect(utf8Decode(run.response!.body!)).toBe('hello');
    expect(run.startedAt).toBeDefined();
    expect(run.endedAt).toBeGreaterThanOrEqual(run.startedAt!);
    expect(broadcast.mock.calls.map(c => c[0])).toEqual([
      { type: 'repeater-run', runId, tabId: 'editor', status: 'pending' },
      { type: 'repeater-run', runId, tabId: 'editor', status: 'completed' },
    ]);
  });

  it('passes the body bytes, keeps a typed Origin and does not remove it', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const runId = await send('POST /data?x=1 HTTP/1.1\r\nOrigin: https://evil.test\r\nContent-Type: text/plain\r\n\r\npayload');
    await service.idle();
    const rule = updateSessionRules.mock.calls[0][0].addRules[0];
    expect(rule.action.requestHeaders).toEqual([{ header: 'Origin', operation: 'set', value: 'https://evil.test' }]);
    expect(rule.condition.requestMethods).toEqual(['post']);
    const init = fetchMock.mock.calls[0][1];
    expect(utf8Decode(init.body)).toBe('payload');
    expect(init.headers).toEqual([['Content-Type', 'text/plain']]);
    const run = await getRun(runId);
    expect(run.status).toBe('completed');
    expect(run.response).toMatchObject({ status: 204, bodyState: 'none' });
  });

  it('falls back to fetch headers when webRequest reported nothing', async () => {
    fetchMock.mockResolvedValue(new Response('x', { status: 201, statusText: 'Created', headers: { 'X-A': 'b' } }));
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.response).toMatchObject({ status: 201, statusText: 'Created', headersSource: 'fetch', setCookie: [] });
    expect(run.response?.headers).toContainEqual({ name: 'x-a', value: 'b' });
    expect(run.reportedRequestHeaders).toBeUndefined();
  });

  it('reads the truncation flag and capped body back from the persisted RepeaterRun', async () => {
    maxBodyBytes = 4;
    fetchMock.mockResolvedValue(new Response(stream([1, 2, 3], [4, 5, 6, 7]), { status: 200 }));
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(Array.from(run.response!.body!)).toEqual([1, 2, 3, 4]);
    expect(run.response?.bodyState).toBe('captured');
    expect(run.response?.truncated).toBe(true);
  });

  it('readBodyLimited: exact fit is not truncated, overflow cancels the stream', async () => {
    expect(await readBodyLimited(stream([1, 2], [3]), 3)).toEqual({ bytes: Uint8Array.from([1, 2, 3]), truncated: false });
    const cancel = vi.fn();
    const infinite = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(8)); }, cancel,
    });
    const out = await readBodyLimited(infinite, 20);
    expect(out.bytes.length).toBe(20);
    expect(out.truncated).toBe(true);
    expect(cancel).toHaveBeenCalled();
  });
});

describe('failures', () => {
  it('removes the rule and releases the mutex when fetch throws; the run fails and is not retried', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const first = await send(GET);
    await service.idle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const rule = updateSessionRules.mock.calls[0][0].addRules[0];
    expect(updateSessionRules.mock.calls[1][0]).toEqual({ removeRuleIds: [rule.id] });
    const run = await getRun(first);
    expect(run).toMatchObject({ status: 'failed', error: 'TypeError: Failed to fetch' });
    expect(run.response).toBeUndefined();
    expect(statuses()).toEqual(['pending', 'failed']);
    // The mutex was released and the watch ended: the same request can be sent again (manually).
    fetchMock.mockResolvedValueOnce(new Response('ok'));
    const second = await send(GET);
    await service.idle();
    expect((await getRun(second)).status).toBe('completed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails (and still removes the rule) when reading the body breaks', async () => {
    const broken = new ReadableStream<Uint8Array>({ pull() { throw new Error('connection reset'); } });
    fetchMock.mockResolvedValue(new Response(broken, { status: 200 }));
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.status).toBe('failed');
    expect(run.error).toContain('connection reset');
    expect(updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [expect.any(Number)] });
  });

  it('keeps the request headers Chrome reported when a send fails after dispatch', async () => {
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [{ name: 'Cookie', value: 'sid=1' }] }));
      throw new DOMException('timed out', 'TimeoutError');
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run).toMatchObject({ status: 'failed', error: 'TimeoutError: timed out', reportedRequestHeaders: [{ name: 'Cookie', value: 'sid=1' }] });
  });

  it('a rejected rule blocks the run and nothing is sent', async () => {
    updateSessionRules.mockRejectedValueOnce(new Error('Rule with id 100000 does not have a valid regex'));
    const id = await send(GET);
    await service.idle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateSessionRules).toHaveBeenCalledTimes(1);
    const run = await getRun(id);
    expect(run.status).toBe('blocked');
    expect(run.blockReason).toContain('nothing was sent');
    expect(run.blockReason).toContain('valid regex');
    expect(statuses()).toEqual(['pending', 'blocked']);
  });
});

describe('blocked runs never reach the network', () => {
  it.each([
    ['lint error', 'GET / HTTP/1.1\r\n\r\nbody', () => undefined, 'cannot send a body'],
    ['host permission', GET, () => contains.mockResolvedValue(false), 'Grant host access for https://host.test'],
    ['regex unsupported', GET, () => isRegexSupported.mockResolvedValue({ isSupported: false, reason: 'syntaxError' }), 'syntaxError'],
    ['permission API failure', GET, () => contains.mockRejectedValue(new Error('no api')), 'no api'],
    ['custom method', 'PURGE /x HTTP/1.1\r\n\r\n', () => undefined, 'PURGE'],
    ['unparsable', 'garbage', () => undefined, 'cannot be parsed'],
  ])('%s', async (_name, raw, arrange, reason) => {
    arrange();
    const id = await send(raw);
    await service.idle();
    const run = await getRun(id);
    expect(run).toMatchObject({ status: 'blocked', requestRaw: raw, tabId: 'editor' });
    expect(run.blockReason).toContain(reason);
    expect(run.endedAt).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateSessionRules).not.toHaveBeenCalled();
    expect(broadcast.mock.calls.map(c => c[0])).toEqual([{ type: 'repeater-run', runId: id, tabId: 'editor', status: 'blocked' }]);
  });

  it('checks the host permission for the origin of the target', async () => {
    await send(GET);
    await service.idle();
    expect(contains).toHaveBeenCalledWith({ origins: ['https://host.test/*'] });
    expect(isRegexSupported).toHaveBeenCalledWith({ regex: '^https://host\\.test/data\\?x=1$', isCaseSensitive: true });
  });
});

describe('opaqueredirect', () => {
  it('takes status, headers and Location from webRequest; no body', async () => {
    const opaque = { type: 'opaqueredirect', status: 0, statusText: '', headers: new Headers(), body: null } as unknown as Response;
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [{ name: 'Cookie', value: 'sid=1' }] }));
      correlator.onHeadersReceived(wr({
        statusCode: 302, statusLine: 'HTTP/1.1 302 Found',
        responseHeaders: [{ name: 'Location', value: '/echo' }, { name: 'Set-Cookie', value: 'redirect=fixture; Path=/' }],
      }));
      correlator.onBeforeRedirect(wr({ redirectUrl: 'https://host.test/echo' }));
      return opaque;
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.status).toBe('completed');
    expect(run.response).toEqual({
      status: 302, statusText: 'Found', headersSource: 'webRequest', bodyState: 'unavailable-redirect',
      headers: [{ name: 'Location', value: '/echo' }, { name: 'Set-Cookie', value: 'redirect=fixture; Path=/' }],
      redirectLocation: 'https://host.test/echo', setCookie: ['redirect=fixture; Path=/'], fetchType: 'opaqueredirect',
    });
    expect(run.reportedRequestHeaders).toEqual([{ name: 'Cookie', value: 'sid=1' }]);
  });

  it('uses the Location header when webRequest has no redirect event, and tolerates silence from webRequest', async () => {
    const opaque = { type: 'opaqueredirect', status: 0, statusText: '', headers: new Headers(), body: null } as unknown as Response;
    fetchMock.mockImplementationOnce(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [] }));
      correlator.onHeadersReceived(wr({
        statusCode: 301, statusLine: 'HTTP/2 301', responseHeaders: [{ name: 'location', value: 'https://other.test/' }],
      }));
      return opaque;
    });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const id1 = await send(GET);
      await vi.advanceTimersByTimeAsync(1000);
      await service.idle();
      expect(await getRun(id1)).toMatchObject({
        response: { status: 301, redirectLocation: 'https://other.test/', headersSource: 'webRequest' },
      });

      fetchMock.mockResolvedValueOnce(opaque);
      const id = await send(GET);
      await vi.advanceTimersByTimeAsync(1000);
      await service.idle();
      const run2 = await getRun(id);
      expect(run2.response).toMatchObject({ status: 0, headersSource: 'fetch', bodyState: 'unavailable-redirect', headers: [] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('per-(method,url) serialization and rule isolation', () => {
  it('runs sends for the same method and URL one after the other, each with its own rule', async () => {
    const gates: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { gates.push(() => resolve(new Response('r'))); }));
    const a = await send(GET);
    const b = await send(GET);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getRun(b)).status).toBe('pending');
    gates[0]();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    gates[1]();
    await service.idle();
    expect((await getRun(a)).status).toBe('completed');
    expect((await getRun(b)).status).toBe('completed');
    const adds = updateSessionRules.mock.calls.filter(c => c[0].addRules).map(c => c[0].addRules[0].id);
    const removes = updateSessionRules.mock.calls.filter(c => c[0].removeRuleIds).map(c => c[0].removeRuleIds[0]);
    expect(new Set(adds).size).toBe(2);
    expect(removes.sort()).toEqual([...adds].sort());
  });

  it('different URLs are independent', async () => {
    const gates: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { gates.push(() => resolve(new Response('r'))); }));
    await send(GET);
    await send('GET /other HTTP/1.1\r\n\r\n');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    gates.forEach(open => open());
    await service.idle();
  });
});

const opaque = () => ({ type: 'opaqueredirect', status: 0, statusText: '', headers: new Headers(), body: null }) as unknown as Response;
const removalCalls = () => updateSessionRules.mock.calls.map(c => c[0]).filter(o => o.removeRuleIds);
const installedIds = () => updateSessionRules.mock.calls.map(c => c[0]).filter(o => o.addRules).map(o => o.addRules[0].id as number);
const failRemovals = () => updateSessionRules.mockImplementation(async (o: { removeRuleIds?: number[] }) => {
  if (o.removeRuleIds) throw new Error('Rule removal refused');
});

describe('rule cleanup failure', () => {
  it('keeps the response, records the error, blocks further sends until a sweep succeeds, then recovers', async () => {
    fetchMock.mockResolvedValue(new Response('first'));
    failRemovals();
    const first = await send(GET);
    await service.idle();
    const [stuck] = installedIds();
    const run = await getRun(first);
    expect(run.status).toBe('completed');
    expect(utf8Decode(run.response!.body!)).toBe('first');
    expect(run.error).toBe(CLEANUP_FAILED + ': Rule removal refused');
    // removeRule retried once before giving up
    expect(removalCalls()).toHaveLength(2);

    // The stale rule may still be active: the next send retries the sweep, the sweep fails, nothing is sent.
    getSessionRules.mockResolvedValue([{ id: stuck }]);
    const second = await send(GET);
    await service.idle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const blocked = await getRun(second);
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockReason).toContain('could not be removed');
    expect(blocked.blockReason).toContain('Rule removal refused');
    expect(getSessionRules).toHaveBeenCalledTimes(1);
    // Any other request is blocked as well (the stale rule could rewrite it, too).
    const other = await send('GET /other HTTP/1.1\r\n\r\n');
    await service.idle();
    expect((await getRun(other)).status).toBe('blocked');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getSessionRules).toHaveBeenCalledTimes(2);

    // Once the sweep works, the next send goes out; the sweep removed the stuck rule first.
    updateSessionRules.mockResolvedValue(undefined);
    updateSessionRules.mockClear();
    fetchMock.mockResolvedValue(new Response('third'));
    const third = await send(GET);
    await service.idle();
    expect(updateSessionRules.mock.calls[0][0]).toEqual({ removeRuleIds: [stuck] });
    expect((await getRun(third)).status).toBe('completed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Healthy again: no more sweeping.
    const sweeps = getSessionRules.mock.calls.length;
    await send(GET);
    await service.idle();
    expect(getSessionRules).toHaveBeenCalledTimes(sweeps);
  });

  it('a failed send whose rule cannot be removed keeps both errors', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    failRemovals();
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.status).toBe('failed');
    expect(run.error).toBe('TypeError: Failed to fetch; ' + CLEANUP_FAILED + ': Rule removal refused');
  });

  it('the id of a rule that could not be removed is not handed out again', async () => {
    fetchMock.mockResolvedValue(new Response('x'));
    failRemovals();
    await send(GET);
    await service.idle();
    const [stuck] = installedIds();
    updateSessionRules.mockResolvedValue(undefined);
    getSessionRules.mockResolvedValue([{ id: stuck }]);
    await send(GET);
    await service.idle();
    await send(GET);
    await service.idle();
    expect(installedIds().filter(id => id === stuck)).toHaveLength(1);
  });

  it('a sweep never removes the rules of sends that are in flight', async () => {
    const gates: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { gates.push(() => resolve(new Response('r'))); }));
    // A (path /a) is in flight with its rule installed.
    const a = await send('GET /a HTTP/1.1\r\nCookie: a=1\r\n\r\n');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [liveId] = installedIds();
    // C (path /c) completes but its rule cannot be removed.
    failRemovals();
    const c = await send('GET /c HTTP/1.1\r\nCookie: c=1\r\n\r\n');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    gates[1]();
    await vi.waitFor(async () => expect((await getRun(c)).error).toContain(CLEANUP_FAILED));
    const stuck = installedIds()[1];
    // D triggers the sweep while A is still running.
    updateSessionRules.mockResolvedValue(undefined);
    updateSessionRules.mockClear();
    getSessionRules.mockResolvedValue([{ id: liveId }, { id: stuck }]);
    const d = await send('GET /d HTTP/1.1\r\nCookie: d=1\r\n\r\n');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(updateSessionRules.mock.calls[0][0]).toEqual({ removeRuleIds: [stuck] });
    gates[0]();
    gates[2]();
    await service.idle();
    expect((await getRun(a)).status).toBe('completed');
    expect((await getRun(d)).status).toBe('completed');
  });
});

describe('boot sweep gates dispatch', () => {
  it('a failed boot sweep blocks sends; each send retries the sweep and proceeds once it works', async () => {
    getSessionRules.mockRejectedValue(new Error('dnr unavailable'));
    await service.sweepAtBoot();
    expect(getSessionRules).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(new Response('ok'));

    const blocked = await send(GET);
    await service.idle();
    expect(getSessionRules).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateSessionRules).not.toHaveBeenCalled();
    expect(await getRun(blocked)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('dnr unavailable') });

    getSessionRules.mockResolvedValue([{ id: 9 }]);
    const sent = await send(GET);
    await service.idle();
    expect(updateSessionRules.mock.calls[0][0]).toEqual({ removeRuleIds: [9] });
    expect((await getRun(sent)).status).toBe('completed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a send that arrives while the boot sweep is running waits for it', async () => {
    let finish!: () => void;
    getSessionRules.mockReturnValue(new Promise(resolve => { finish = () => resolve([]); }));
    fetchMock.mockResolvedValue(new Response('ok'));
    const sweep = service.sweepAtBoot();
    const id = await send(GET);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(fetchMock).not.toHaveBeenCalled();
    finish();
    await sweep;
    await service.idle();
    expect((await getRun(id)).status).toBe('completed');
  });
});

describe('permission re-check', () => {
  it('a permission revoked while the send was queued blocks it right before the rule is installed', async () => {
    let release!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = () => resolve(new Response('r')); }));
    const a = await send(GET);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const b = await send(GET); // queued behind A; the permission was still granted when it was planned
    expect((await getRun(b)).status).toBe('pending');
    contains.mockResolvedValue(false);
    release();
    await service.idle();
    expect((await getRun(a)).status).toBe('completed');
    const run = await getRun(b);
    expect(run.status).toBe('blocked');
    expect(run.blockReason).toContain('Grant host access for https://host.test');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(installedIds()).toHaveLength(1);
  });

  it('a failing permission check at dispatch blocks too', async () => {
    let release!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = () => resolve(new Response('r')); }));
    await send(GET);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const b = await send(GET);
    contains.mockRejectedValue(new Error('api down'));
    release();
    await service.idle();
    expect(await getRun(b)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('api down') });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('canonical request key', () => {
  it('get and GET for the same URL are serialized', async () => {
    const gates: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { gates.push(() => resolve(new Response('r'))); }));
    await send('get /data?x=1 HTTP/1.1\r\n\r\n');
    await send('GET /data?x=1 HTTP/1.1\r\n\r\n');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gates[0]();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    gates[1]();
    await service.idle();
    const methods = updateSessionRules.mock.calls.map(c => c[0]).filter(o => o.addRules).map(o => o.addRules[0].condition.requestMethods);
    expect(methods).toEqual([['get'], ['get']]);
  });
});

describe('webRequest correlation', () => {
  it('ignores late events of a previous send and a same-key unrelated request', async () => {
    fetchMock.mockImplementationOnce(async () => {
      correlator.onSendHeaders(wr({ requestId: 'old', requestHeaders: [{ name: 'X', value: 'old' }] }));
      correlator.onHeadersReceived(wr({ requestId: 'old', statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [] }));
      return new Response('one');
    });
    await send(GET);
    await service.idle();
    fetchMock.mockImplementationOnce(async () => {
      // Late events of the first request show up before and after this send reaches the wire.
      correlator.onHeadersReceived(wr({ requestId: 'old', statusCode: 418, statusLine: 'HTTP/1.1 418 Teapot', responseHeaders: [] }));
      correlator.onSendHeaders(wr({ requestId: 'new', requestHeaders: [{ name: 'Cookie', value: 'sid=1' }] }));
      correlator.onHeadersReceived(wr({ requestId: 'old', statusCode: 418, statusLine: 'HTTP/1.1 418 Teapot', responseHeaders: [] }));
      correlator.onHeadersReceived(wr({
        requestId: 'new', statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [{ name: 'X-Mine', value: '1' }],
      }));
      return new Response('two');
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.reportedRequestHeaders).toEqual([{ name: 'Cookie', value: 'sid=1' }]);
    expect(run.response).toMatchObject({ status: 200, headers: [{ name: 'X-Mine', value: '1' }], headersSource: 'webRequest' });
  });

  it('two candidate requests for the same method and URL: Chrome metadata is not reported, fetch data is', async () => {
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestId: 'a', requestHeaders: [{ name: 'Cookie', value: 'a' }] }));
      correlator.onSendHeaders(wr({ requestId: 'b', requestHeaders: [{ name: 'Cookie', value: 'b' }] }));
      correlator.onHeadersReceived(wr({ requestId: 'a', statusCode: 500, statusLine: 'HTTP/1.1 500 X', responseHeaders: [] }));
      return new Response('x', { status: 201, headers: { 'x-f': '1' } });
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.reportedRequestHeaders).toBeUndefined();
    expect(run.response).toMatchObject({ status: 201, headersSource: 'fetch' });
  });
});

describe('redirect metadata', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('waits for onBeforeRedirect after onHeadersReceived and merges status, headers and Location', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [{ name: 'Cookie', value: 'sid=1' }] }));
      correlator.onHeadersReceived(wr({
        statusCode: 302, statusLine: 'HTTP/1.1 302 Found', responseHeaders: [{ name: 'Location', value: '/echo' }],
      }));
      setTimeout(() => correlator.onBeforeRedirect(wr({ redirectUrl: 'https://host.test/echo' })), 200);
      return opaque();
    });
    const id = await send(GET);
    await vi.advanceTimersByTimeAsync(100);
    expect((await getRun(id)).status).toBe('pending');
    await vi.advanceTimersByTimeAsync(300);
    await service.idle();
    expect((await getRun(id)).response).toMatchObject({
      status: 302, statusText: 'Found', redirectLocation: 'https://host.test/echo', headers: [{ name: 'Location', value: '/echo' }],
    });
  });

  it('gives up at the 500 ms deadline and falls back to the Location header', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [] }));
      correlator.onHeadersReceived(wr({
        statusCode: 302, statusLine: 'HTTP/1.1 302 Found', responseHeaders: [{ name: 'Location', value: '/fallback' }],
      }));
      setTimeout(() => correlator.onBeforeRedirect(wr({ redirectUrl: 'https://host.test/too-late' })), 5000);
      return opaque();
    });
    const id = await send(GET);
    await vi.advanceTimersByTimeAsync(300);
    expect((await getRun(id)).status).toBe('pending');
    await vi.advanceTimersByTimeAsync(400);
    await service.idle();
    expect((await getRun(id)).response).toMatchObject({ status: 302, redirectLocation: '/fallback' });
  });
});

describe('storing the final result fails', () => {
  it('writes a minimal terminal status, broadcasts it and never replays the request', async () => {
    fetchMock.mockResolvedValue(new Response('payload'));
    storeFaults.failNext = 1;
    const id = await send(GET);
    await service.idle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const run = await getRun(id);
    expect(run.status).toBe('completed');
    expect(run.error).toContain('Response could not be stored: QuotaExceededError: disk full');
    expect(run.response).toBeUndefined();
    expect(run.endedAt).toBeDefined();
    expect(statuses()).toEqual(['pending', 'completed']);
    expect(updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [expect.any(Number)] });
  });

  it('a failed request stays failed and keeps its own error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    storeFaults.failNext = 1;
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.status).toBe('failed');
    expect(run.error).toBe('TypeError: Failed to fetch; Response could not be stored: QuotaExceededError: disk full');
  });

  it('when even the minimal write fails the run stays pending for boot recovery; nothing is replayed or thrown', async () => {
    fetchMock.mockResolvedValue(new Response('payload'));
    storeFaults.failNext = 2;
    const id = await send(GET);
    await service.idle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getRun(id)).status).toBe('pending');
    // Nothing durable could be written, yet the open UI is told the run is over instead of staying on 'pending'.
    expect(broadcast).toHaveBeenLastCalledWith({ type: 'repeater-run', runId: id, tabId: 'editor', status: 'failed' });
    expect(statuses()).toEqual(['pending', 'failed']);
    // The service keeps working.
    fetchMock.mockResolvedValue(new Response('again'));
    const next = await send(GET);
    await service.idle();
    expect((await getRun(next)).status).toBe('completed');
  });
});

describe('service worker keepalive', () => {
  afterEach(() => { vi.useRealTimers(); });
  const pings = () => getPlatformInfo.mock.calls.length;

  it('starts with in-flight work, keeps pinging while any send runs and stops after the last one settled', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const gates: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { gates.push(() => resolve(new Response('r'))); }));
    expect(vi.getTimerCount()).toBe(0);
    await send(GET);
    await send('GET /other HTTP/1.1\r\n\r\n');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    expect(pings()).toBe(1);
    gates[0]();
    await vi.waitFor(() => expect(statuses().filter(s => s === 'completed')).toHaveLength(1));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    expect(pings()).toBe(2);
    gates[1]();
    await service.idle();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(pings()).toBe(2);
  });

  it('stops after a failed send as well, and restarts for the next one', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await send(GET);
    await service.idle();
    expect(vi.getTimerCount()).toBe(0);
    let release!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = () => resolve(new Response('r')); }));
    await send(GET);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(vi.getTimerCount()).toBe(1);
    release();
    await service.idle();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops after a blocked send and after a send whose result could not be stored', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    updateSessionRules.mockRejectedValueOnce(new Error('bad rule'));
    await send(GET);
    await service.idle();
    expect(vi.getTimerCount()).toBe(0);
    fetchMock.mockResolvedValue(new Response('r'));
    storeFaults.failNext = 2;
    await send(GET);
    await service.idle();
    expect(vi.getTimerCount()).toBe(0);
  });
});

const GET_A = 'GET /a HTTP/1.1\r\nCookie: a=1\r\n\r\n';
const GET_B = 'GET /b HTTP/1.1\r\nCookie: b=1\r\n\r\n';
const GET_C = 'GET /c HTTP/1.1\r\nCookie: c=1\r\n\r\n';
const GET_D = 'GET /d HTTP/1.1\r\nCookie: d=1\r\n\r\n';
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20));

/** Makes the `nth` permission check from now on wait until grant() is called; every other check answers true. */
function holdPermissionCheck(nth: number) {
  const target = contains.mock.calls.length + nth;
  let release: ((granted: boolean) => void) | undefined;
  contains.mockImplementation(() => contains.mock.calls.length === target
    ? new Promise<boolean>(resolve => { release = resolve; }) : Promise.resolve(true));
  return { reached: () => release !== undefined, grant: (granted: boolean) => release!(granted) };
}

describe('admission: cleanup state is re-checked before the rule id is reserved and before fetch', () => {
  /** updateSessionRules whose removal can be made to fail and whose addRules for /b can be held back. */
  function rig() {
    const state = { failRemove: false, releaseAdd: undefined as undefined | (() => void), holdB: false };
    updateSessionRules.mockImplementation(async (o: { addRules?: Array<{ condition: { regexFilter: string } }>; removeRuleIds?: number[] }) => {
      if (o.removeRuleIds && state.failRemove) throw new Error('Rule removal refused');
      if (o.addRules && state.holdB && o.addRules[0].condition.regexFilter.includes('/b')) {
        await new Promise<void>(resolve => { state.releaseAdd = resolve; });
      }
    });
    return state;
  }

  it('a send that was in its permission check when another send entered cleanup-required never reaches fetch', async () => {
    const state = rig();
    state.failRemove = true;
    let releaseA!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { releaseA = () => resolve(new Response('a')); }));
    const a = await send(GET_A);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // B stands in its permission check ...
    const holdDispatchCheck = holdPermissionCheck(2); // B's plan() check, then its dispatch check
    const b = await send(GET_B);
    await vi.waitFor(() => expect(holdDispatchCheck.reached()).toBe(true));
    // ... while A finishes and its rule cannot be removed: cleanup-required.
    getSessionRules.mockRejectedValue(new Error('dnr unavailable'));
    releaseA();
    await vi.waitFor(async () => expect((await getRun(a)).error).toContain(CLEANUP_FAILED));
    holdDispatchCheck.grant(true);
    await service.idle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await getRun(b)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('dnr unavailable') });
    expect(installedIds()).toHaveLength(1);
  });

  it('... and when the retried sweep succeeds the admission round repeats and the send goes out', async () => {
    const state = rig();
    state.failRemove = true;
    let releaseA!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { releaseA = () => resolve(new Response('a')); }));
    fetchMock.mockResolvedValue(new Response('b'));
    const a = await send(GET_A);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [stuck] = installedIds();
    const holdDispatchCheck = holdPermissionCheck(2); // B's plan() check, then its dispatch check
    const b = await send(GET_B);
    await vi.waitFor(() => expect(holdDispatchCheck.reached()).toBe(true));
    releaseA();
    await vi.waitFor(async () => expect((await getRun(a)).error).toContain(CLEANUP_FAILED));
    state.failRemove = false;
    getSessionRules.mockResolvedValue([{ id: stuck }]);
    holdDispatchCheck.grant(true);
    await service.idle();
    expect((await getRun(b)).status).toBe('completed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The sweep ran before B reserved its id, and removed only the stale rule.
    expect(removalCalls()).toContainEqual({ removeRuleIds: [stuck] });
  });

  it('a send reserved but not yet installed when the sweep runs keeps its id', async () => {
    const state = rig();
    state.holdB = true;
    fetchMock.mockResolvedValue(new Response('r'));
    const b = await send(GET_B);
    await vi.waitFor(() => expect(state.releaseAdd).toBeDefined());
    const [reservedByB] = installedIds();
    // A completes while B's rule is still being installed; A's rule cannot be removed.
    state.failRemove = true;
    const a = await send(GET_A);
    await vi.waitFor(async () => expect((await getRun(a)).error).toContain(CLEANUP_FAILED));
    const stuck = installedIds()[1];
    // C triggers the sweep: Chrome lists both rules; B's reserved id must survive.
    state.failRemove = false;
    getSessionRules.mockResolvedValue([{ id: reservedByB }, { id: stuck }]);
    const c = await send(GET_C);
    await vi.waitFor(async () => expect((await getRun(c)).status).toBe('completed'));
    expect(removalCalls()[0]).toEqual({ removeRuleIds: [stuck] });
    expect(removalCalls().flatMap(o => o.removeRuleIds)).not.toContain(reservedByB);
    state.releaseAdd!();
    await service.idle();
    expect((await getRun(b)).status).toBe('completed');
  });

  it('a cleanup failure that happens while a rule is being installed blocks that send right before fetch and removes its rule', async () => {
    const state = rig();
    state.holdB = true;
    fetchMock.mockResolvedValue(new Response('r'));
    const b = await send(GET_B);
    await vi.waitFor(() => expect(state.releaseAdd).toBeDefined());
    const [reservedByB] = installedIds();
    state.failRemove = true;
    const a = await send(GET_A);
    await vi.waitFor(async () => expect((await getRun(a)).error).toContain(CLEANUP_FAILED));
    state.failRemove = false;
    state.releaseAdd!();
    await service.idle();
    expect(await getRun(b)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('could not be removed') });
    expect(fetchMock).toHaveBeenCalledTimes(1); // A only
    expect(removalCalls()).toContainEqual({ removeRuleIds: [reservedByB] });
  });
});

describe('session rule cleanup deadlines', () => {
  afterEach(() => { vi.useRealTimers(); });
  const never = () => new Promise<never>(() => undefined);

  it('a boot sweep that never settles refuses sends after the deadline, frees the key and keeps dispatch closed until a sweep works', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    getSessionRules.mockReturnValue(never());
    fetchMock.mockResolvedValue(new Response('ok'));
    void service.sweepAtBoot();
    const first = await send(GET);
    const second = await send(GET); // same key, queued behind the first
    const other = await send(GET_B);
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS - 100);
    expect((await getRun(first)).status).toBe('pending');
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await service.idle();
    for (const id of [first, second, other]) {
      expect(await getRun(id)).toMatchObject({
        status: 'blocked', blockReason: expect.stringContaining('DNR cleanup did not complete; send refused'),
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateSessionRules).not.toHaveBeenCalled();

    // The next sweep works: dispatch opens again.
    getSessionRules.mockResolvedValue([]);
    const sent = await send(GET);
    await service.idle();
    expect((await getRun(sent)).status).toBe('completed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('during cleanup-required a hung sweep is bounded, sends are refused and the live rules of other sends are untouched', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const gates: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { gates.push(() => resolve(new Response('r'))); }));
    const a = await send(GET_A);
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // C finishes, its rule cannot be removed.
    updateSessionRules.mockImplementation(async (o: { removeRuleIds?: number[] }) => {
      if (o.removeRuleIds) throw new Error('Rule removal refused');
    });
    const c = await send(GET_C);
    await vi.advanceTimersByTimeAsync(50);
    gates[1]();
    await vi.advanceTimersByTimeAsync(50);
    expect((await getRun(c)).error).toContain(CLEANUP_FAILED);
    updateSessionRules.mockClear();
    getSessionRules.mockReturnValue(never());
    const d1 = await send(GET_D);
    const d2 = await send(GET_D);
    const e = await send(GET_B);
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS * 2 + 100);
    for (const id of [d1, d2, e]) {
      expect(await getRun(id)).toMatchObject({
        status: 'blocked', blockReason: expect.stringContaining('DNR cleanup did not complete; send refused'),
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2); // A and C only
    expect(updateSessionRules).not.toHaveBeenCalled(); // not even an attempt to remove A's live rule
    gates[0]();
    await vi.advanceTimersByTimeAsync(50);
    expect((await getRun(a)).status).toBe('completed');
  });

  it.each(['completed', 'failed'] as const)('keeps a %s result with a cleanup note when removal times out', async status => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let rejectRemoval!: (error: Error) => void;
    const removal = new Promise<void>((_, reject) => { rejectRemoval = reject; });
    updateSessionRules.mockResolvedValueOnce(undefined).mockReturnValueOnce(removal);
    if (status === 'completed') fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    else fetchMock.mockRejectedValue(new Error('fetch failed'));

    const id = await send(GET);
    await vi.advanceTimersByTimeAsync(0);
    expect(removalCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await service.idle();
    const run = await getRun(id);
    expect(run.status).toBe(status);
    expect(run.error).toContain(CLEANUP_FAILED);
    expect(run.error).toContain('cleanup did not complete');
    if (status === 'completed') expect(run.response?.status).toBe(204);
    else expect(run.error).toContain('fetch failed');

    rejectRemoval(new Error('late rejection'));
    await vi.advanceTimersByTimeAsync(0);
    expect(removalCalls()).toHaveLength(1);
  });

  it('a timed-out rule list cannot remove rules or close admission after a successful retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let resolveOld!: (rules: Array<{ id: number }>) => void;
    getSessionRules.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    const first = service.sweepAtBoot();
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await first;

    getSessionRules.mockResolvedValue([{ id: RULE_ID_BASE }]);
    await service.sweepAtBoot();
    expect(removalCalls()).toEqual([{ removeRuleIds: [RULE_ID_BASE] }]);
    updateSessionRules.mockClear();
    resolveOld([{ id: RULE_ID_BASE }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(removalCalls()).toEqual([]);

    fetchMock.mockResolvedValue(new Response('ok'));
    const id = await send(GET);
    await service.idle();
    expect((await getRun(id)).status).toBe('completed');
    expect(getSessionRules).toHaveBeenCalledTimes(2);
  });

  it('a late answer of a timed-out sweep is ignored', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let late!: (rules: Array<{ id: number }>) => void;
    getSessionRules.mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
    const sweep = service.sweepAtBoot();
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await sweep;
    late([]);
    await vi.advanceTimersByTimeAsync(10);
    fetchMock.mockResolvedValue(new Response('x'));
    getSessionRules.mockResolvedValue([]);
    const id = await send(GET);
    await service.idle();
    // Still closed after the late answer: a retry sweep was needed (getSessionRules called a second time).
    expect(getSessionRules).toHaveBeenCalledTimes(2);
    expect((await getRun(id)).status).toBe('completed');
  });
});

describe('permission is re-checked after the rule is installed', () => {
  it('a revocation during installation blocks the send before fetch and removes the rule', async () => {
    updateSessionRules.mockImplementation(async (o: { addRules?: unknown[] }) => {
      if (o.addRules) contains.mockResolvedValue(false);
    });
    const id = await send(GET);
    await service.idle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getRun(id)).toMatchObject({
      status: 'blocked', blockReason: expect.stringContaining('Grant host access for https://host.test'),
    });
    const [rule] = installedIds();
    expect(removalCalls()).toEqual([{ removeRuleIds: [rule] }]);
  });

  it('bounds a hung removal after revocation and releases the key while reserving the rule until cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const release = vi.spyOn(RuleIdAllocator.prototype, 'release');
    try {
      let removing!: () => void;
      const removalStarted = new Promise<void>(resolve => { removing = resolve; });
      updateSessionRules.mockImplementationOnce(async () => { contains.mockResolvedValueOnce(false); })
        .mockImplementationOnce(() => {
          removing();
          return new Promise<never>(() => {});
        });
      getSessionRules.mockReturnValueOnce(new Promise<never>(() => {}));
      const first = await send(GET);
      await removalStarted;
      const [rule] = installedIds();
      expect(removalCalls()).toEqual([{ removeRuleIds: [rule] }]);
      const queued = await send(GET);
      await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS - 1);
      expect((await getRun(first)).status).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(getSessionRules).toHaveBeenCalledOnce(); // queued send acquired the same key
      await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
      await service.idle();
      expect(await getRun(first)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('Grant host access') });
      expect(await getRun(queued)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('cleanup did not complete') });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalledWith(rule);

      getSessionRules.mockResolvedValue([{ id: rule }]);
      fetchMock.mockResolvedValue(new Response('ok'));
      const recovered = await send(GET);
      await service.idle();
      expect(removalCalls()[1]).toEqual({ removeRuleIds: [rule] });
      expect(release).toHaveBeenCalledWith(rule);
      expect((await getRun(recovered)).status).toBe('completed');
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      release.mockRestore();
      vi.useRealTimers();
    }
  });

  it('bounds a hung rule installation, avoids fetch, reserves the rule id, and requires explicit removal even if snapshot omits it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const release = vi.spyOn(RuleIdAllocator.prototype, 'release');
    try {
      let installing!: () => void;
      let finishInstall!: () => void;
      const installStarted = new Promise<void>(resolve => { installing = resolve; });
      updateSessionRules.mockImplementationOnce(() => {
        installing();
        return new Promise<void>(resolve => { finishInstall = resolve; });
      });
      const first = await send(GET);
      await installStarted;
      const [rule] = installedIds();
      const queued = await send(GET);

      await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
      await service.idle();
      expect(getSessionRules).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalledWith(rule);
      expect(await getRun(first)).toMatchObject({
        status: 'blocked',
        blockReason: expect.stringContaining('installation timed out'),
      });
      expect(await getRun(queued)).toMatchObject({
        status: 'blocked',
        blockReason: expect.stringContaining('cleanup did not complete'),
      });

      // While the install call is still unsettled, a sweep must NOT reopen admission even if getSessionRules returns [].
      getSessionRules.mockResolvedValue([]);
      const stillHung = await send(GET);
      await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
      await service.idle();
      expect((await getRun(stillHung)).status).toBe('blocked');
      expect(release).not.toHaveBeenCalledWith(rule);
      expect(removalCalls()).toEqual([]);

      // Once the install settles, the sweep explicitly removes `rule` even when getSessionRules() omits it.
      finishInstall();
      await vi.advanceTimersByTimeAsync(0);
      updateSessionRules.mockResolvedValue(undefined);
      fetchMock.mockResolvedValue(new Response('ok'));
      const recovered = await send(GET);
      await service.idle();
      expect(removalCalls()).toContainEqual({ removeRuleIds: [rule] });
      expect(release).toHaveBeenCalledWith(rule);
      expect((await getRun(recovered)).status).toBe('completed');
    } finally {
      release.mockRestore();
      vi.useRealTimers();
    }
  });

  it('a failing permission check after installation blocks too', async () => {
    updateSessionRules.mockImplementation(async (o: { addRules?: unknown[] }) => {
      if (o.addRules) contains.mockRejectedValue(new Error('api down'));
    });
    const id = await send(GET);
    await service.idle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getRun(id)).toMatchObject({ status: 'blocked', blockReason: expect.stringContaining('api down') });
    expect(removalCalls()).toHaveLength(1);
  });
});

describe('the binding window opens immediately before fetch', () => {
  it('a same-key event that appears while the rule is installed is not this run metadata', async () => {
    updateSessionRules.mockImplementation(async (o: { addRules?: unknown[] }) => {
      if (!o.addRules) return;
      correlator.onSendHeaders(wr({ requestId: 'early', requestHeaders: [{ name: 'X-Early', value: '1' }] }));
      correlator.onHeadersReceived(wr({ requestId: 'early', statusCode: 418, statusLine: 'HTTP/1.1 418 T', responseHeaders: [] }));
    });
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestId: 'mine', requestHeaders: [{ name: 'Cookie', value: 'sid=1' }] }));
      correlator.onHeadersReceived(wr({
        requestId: 'mine', statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [{ name: 'X-Mine', value: '1' }],
      }));
      return new Response('ok');
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.reportedRequestHeaders).toEqual([{ name: 'Cookie', value: 'sid=1' }]);
    expect(run.response).toMatchObject({ status: 200, headersSource: 'webRequest', headers: [{ name: 'X-Mine', value: '1' }] });
  });

  it('with only an early same-key event the run falls back to fetch metadata', async () => {
    updateSessionRules.mockImplementation(async (o: { addRules?: unknown[] }) => {
      if (o.addRules) correlator.onSendHeaders(wr({ requestId: 'early', requestHeaders: [{ name: 'X-Early', value: '1' }] }));
    });
    fetchMock.mockResolvedValue(new Response('ok', { status: 201, headers: { 'x-f': '1' } }));
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.reportedRequestHeaders).toBeUndefined();
    expect(run.response).toMatchObject({ status: 201, headersSource: 'fetch' });
  });

  it('ignores a retired ID during fetch and accepts current headers from a slower browser clock', async () => {
    correlator.onSendHeaders(wr({ requestId: 'stale' }));
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestId: 'stale', timeStamp: 1, requestHeaders: [{ name: 'X-Stale', value: '1' }] }));
      correlator.onSendHeaders(wr({ requestId: 'mine', timeStamp: Date.now() - 50, requestHeaders: [{ name: 'X-Mine', value: '1' }] }));
      return new Response('ok');
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.reportedRequestHeaders).toEqual([{ name: 'X-Mine', value: '1' }]);
  });
});

describe('Chrome response metadata with missing fields', () => {
  it('a redirect whose only usable event is onBeforeRedirect still reports status, headers and Set-Cookie', async () => {
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [] }));
      correlator.onBeforeRedirect(wr({
        redirectUrl: 'https://host.test/n', statusCode: 302, statusLine: 'HTTP/1.1 302 Found',
        responseHeaders: [{ name: 'Set-Cookie', value: 's=1' }, { name: 'Location', value: '/n' }],
      }));
      return opaque();
    });
    const run = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(run.response).toMatchObject({
      status: 302, statusText: 'Found', redirectLocation: 'https://host.test/n', headersSource: 'webRequest', setCookie: ['s=1'],
    });
  });

  it('Chrome omitting responseHeaders keeps the fetch headers; an explicit empty list is reported as empty', async () => {
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestHeaders: [] }));
      correlator.onHeadersReceived(wr({ statusCode: 200, statusLine: 'HTTP/1.1 200 OK' }));
      return new Response('ok', { headers: { 'x-f': 'fetch' } });
    });
    const missing = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(missing.response?.headersSource).toBe('fetch');
    expect(missing.response?.headers).toContainEqual({ name: 'x-f', value: 'fetch' });
    fetchMock.mockImplementation(async () => {
      correlator.onSendHeaders(wr({ requestId: 'second', requestHeaders: [] }));
      correlator.onHeadersReceived(wr({ requestId: 'second', statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [] }));
      return new Response('ok', { headers: { 'x-f': 'fetch' } });
    });
    const empty = await getRun(await send(GET).then(async id => { await service.idle(); return id; }));
    expect(empty.response).toMatchObject({ headersSource: 'webRequest', headers: [] });
  });
});

describe('a real aborted IndexedDB transaction while storing the result', () => {
  it('is reported once through the fallback path, with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', record);
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, ...args: Parameters<typeof realPut>) {
      const request = realPut.apply(this, args);
      this.transaction.abort(); // the write request and tx.done both reject with AbortError
      return request;
    });
    try {
      fetchMock.mockResolvedValue(new Response('payload'));
      const id = await send(GET);
      await service.idle();
      await settle();
      expect(unhandled).toEqual([]);
      const run = await getRun(id);
      expect(run.status).toBe('completed');
      expect(run.error).toContain('Response could not be stored: AbortError');
      expect(run.response).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', record);
      vi.restoreAllMocks();
    }
  });
});
