import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DB_NAME, getBody, getExchange, listExchangesPage, listRecordings } from '../shared/db';
import { HISTORY_PORT, type PortMessage, type TabCaptureState } from '../shared/messages';
import { SETTINGS_STORAGE_KEY } from '../shared/settings';
import { BodyBudget, resetSharedBodyBudgetForTests } from './capture/body-budget';
import { getBackground, onBootHooks, REPEATER_UNAVAILABLE, startBackground, type BackgroundContext } from './index';
import { CAPTURE_GAPS_KEY, CAPTURE_STATE_KEY } from './recovery';

// ---- minimal chrome mock ---------------------------------------------------

function makeEvent<F extends (...args: any[]) => any>() {
  const listeners: F[] = [];
  return { listeners, addListener: (f: F) => { listeners.push(f); }, removeListener: () => undefined,
    emit: (...args: Parameters<F>) => listeners.map(f => f(...args)) };
}

interface Mock {
  local: Record<string, unknown>;
  session: Record<string, unknown>;
  targets: Array<{ type: string; id: string; tabId?: number; attached: boolean; title: string; url: string }>;
  existingTabs: Set<number>;
  hostPermission: boolean;
  bodies: Record<string, { body: string; base64Encoded?: boolean }>;
  commands: Array<{ target: any; method: string; params: any }>;
  attached: number[];
  attachCalls: number[];
  detachCalls: number[];
}
let mock: Mock;
let chromeMock: any;

function installChrome(): void {
  mock = { local: {}, session: {}, targets: [], existingTabs: new Set([1, 2, 3, 9]), hostPermission: true, bodies: {},
    commands: [], attached: [], attachCalls: [], detachCalls: [] };
  chromeMock = {
    runtime: { id: 'ext-id', onMessage: makeEvent(), onConnect: makeEvent() },
    storage: {
      local: { get: async (k: string) => ({ [k]: mock.local[k] }) },
      session: {
        get: async (k: string | string[]) => Object.fromEntries([k].flat().map(key => [key, mock.session[key]])),
        set: async (o: Record<string, unknown>) => { Object.assign(mock.session, JSON.parse(JSON.stringify(o))); },
      },
      onChanged: makeEvent(),
    },
    debugger: {
      attach: vi.fn(async ({ tabId }: { tabId: number }) => { mock.attachCalls.push(tabId); mock.attached.push(tabId); }),
      detach: vi.fn(async ({ tabId }: { tabId: number }) => { mock.detachCalls.push(tabId); mock.attached = mock.attached.filter(t => t !== tabId); }),
      sendCommand: vi.fn(async (target: any, method: string, params: any) => {
        mock.commands.push({ target, method, params });
        if (method === 'Network.getResponseBody') return mock.bodies[params.requestId] ?? { body: '', base64Encoded: false };
        if (method === 'Network.getRequestPostData') return { postData: 'posted' };
        return {};
      }),
      getTargets: vi.fn(async () => mock.targets),
      onEvent: makeEvent(), onDetach: makeEvent(),
    },
    webRequest: Object.fromEntries(['onBeforeRequest', 'onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred']
      .map(n => [n, { ...makeEvent(), addListener: vi.fn((f: any) => { (chromeMock.webRequest[n] as any).listeners.push(f); }) }])),
    webNavigation: { onCreatedNavigationTarget: makeEvent() },
    tabs: { onRemoved: makeEvent(), get: vi.fn(async (id: number) => { if (!mock.existingTabs.has(id)) throw new Error('No tab'); return { id }; }) },
    permissions: { contains: vi.fn(async () => mock.hostPermission), onRemoved: makeEvent() },
  };
  (globalThis as any).chrome = chromeMock;
}

const fixture = (name: string): Array<{ sessionId?: string; method: string; params: any }> =>
  JSON.parse(readFileSync(new URL(`./capture/__fixtures__/${name}.json`, import.meta.url), 'utf8'));

let ctx: BackgroundContext;
let port: { name: string; sender: { id: string; origin?: string }; postMessage: ReturnType<typeof vi.fn>; onDisconnect: ReturnType<typeof makeEvent> };
const portMessages = (): PortMessage[] => port.postMessage.mock.calls.map(c => c[0]);

function request(message: unknown, senderId = 'ext-id', origin: string | null = `chrome-extension://${senderId}`): Promise<any> {
  return new Promise(resolve => {
    const handled = chromeMock.runtime.onMessage.listeners[0](message, { id: senderId, ...(origin ? { origin } : {}) }, resolve);
    if (handled !== true) resolve(undefined);
  });
}
const emitCdp = (tabId: number, events: Array<{ sessionId?: string; method: string; params: any }>) => {
  for (const e of events) chromeMock.debugger.onEvent.emit({ tabId, ...(e.sessionId ? { sessionId: e.sessionId } : {}) }, e.method, e.params);
};
const settle = () => new Promise(r => setTimeout(r, 15));
const states = async (): Promise<TabCaptureState[]> => (await request({ type: 'capture/state' })).tabs;

async function boot(): Promise<void> {
  ctx = startBackground();
  await ctx.init;
  port = { name: HISTORY_PORT, sender: { id: 'ext-id', origin: 'chrome-extension://ext-id' }, postMessage: vi.fn(), onDisconnect: makeEvent() };
  chromeMock.runtime.onConnect.emit(port);
  await settle();
}

beforeEach(async () => {
  await deleteDB(DB_NAME);
  resetSharedBodyBudgetForTests();
  installChrome();
});
afterEach(async () => {
  await ctx?.init;
  await ctx?.writer.close();
  vi.restoreAllMocks();
});

describe('listener registration (MV3)', () => {
  it('registers every chrome listener synchronously, before any await', () => {
    ctx = startBackground();
    const event = (e: { listeners: unknown[] }) => e.listeners.length;
    expect(event(chromeMock.runtime.onMessage)).toBe(1);
    expect(event(chromeMock.runtime.onConnect)).toBe(1);
    expect(event(chromeMock.storage.onChanged)).toBe(1);
    expect(event(chromeMock.debugger.onEvent)).toBe(1);
    expect(event(chromeMock.debugger.onDetach)).toBe(1);
    expect(event(chromeMock.webNavigation.onCreatedNavigationTarget)).toBe(1);
    expect(event(chromeMock.tabs.onRemoved)).toBe(1);
    expect(event(chromeMock.permissions.onRemoved)).toBe(1);
    for (const name of ['onBeforeRequest', 'onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred']) {
      // The Repeater registers its own tabId -1 listener on three of these events (M4a).
      const repeaterToo = ['onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect'].includes(name);
      expect(chromeMock.webRequest[name].addListener).toHaveBeenCalledTimes(repeaterToo ? 2 : 1);
      const [, filter, extra] = chromeMock.webRequest[name].addListener.mock.calls[0];
      expect(filter).toEqual({ urls: ['<all_urls>'] });
      if (['onSendHeaders'].includes(name)) expect(extra).toEqual(['requestHeaders', 'extraHeaders']);
      if (['onHeadersReceived', 'onCompleted', 'onBeforeRedirect'].includes(name)) expect(extra).toEqual(['responseHeaders', 'extraHeaders']);
    }
    expect(getBackground()).toBe(ctx);
  });

  it('exposes boot hooks and replaceable handlers for M4', async () => {
    const hook = vi.fn();
    onBootHooks.push(hook);
    await boot();
    expect(hook).toHaveBeenCalledOnce();
    expect(ctx.bootHooks).toBe(onBootHooks);
    onBootHooks.length = 0;
    ctx.handlers['repeater/send'] = async () => ({ ok: true, runId: 'x' });
    expect(await request({ type: 'repeater/send', tabId: 't', raw: 'GET / HTTP/1.1', target: { scheme: 'https', host: 'a.test' } }))
      .toEqual({ ok: true, runId: 'x' });
  });
});

describe('runtime messages', () => {
  it('repeater/send is not available yet', async () => {
    await boot();
    expect(await request({ type: 'repeater/send', tabId: 't', raw: 'GET / HTTP/1.1', target: { scheme: 'https', host: 'a.test' } }))
      .toEqual({ ok: false, error: REPEATER_UNAVAILABLE });
  });

  it('ignores messages from other senders and non-requests', async () => {
    await boot();
    expect(await request({ type: 'capture/state' }, 'someone-else')).toBeUndefined();
    // same extension id but not an extension page (e.g. a content script reports the web page origin)
    expect(await request({ type: 'capture/state' }, 'ext-id', 'https://evil.example')).toBeUndefined();
    expect(await request({ type: 'capture/state' }, 'ext-id', null)).toBeUndefined();
    expect(await request({ type: 'nope' })).toBeUndefined();
    expect(await request('hello')).toBeUndefined();
  });

  it('webRequest mode needs the <all_urls> host permission', async () => {
    await boot();
    mock.hostPermission = false;
    const denied = await request({ type: 'capture/start', tabId: 1, mode: 'webRequest' });
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/all_urls/);
    expect(await states()).toEqual([]);
    mock.hostPermission = true;
    expect(await request({ type: 'capture/start', tabId: 1, mode: 'webRequest' })).toEqual({ ok: true });
    expect((await states())[0]).toMatchObject({ tabId: 1, mode: 'webRequest' });
  });

  it('settings/changed reloads settings from storage', async () => {
    await boot();
    expect(ctx.settings.get().maxBodyBytes).not.toBe(2048);
    mock.local[SETTINGS_STORAGE_KEY] = { maxBodyBytes: 2048 };
    expect(await request({ type: 'settings/changed' })).toEqual({ ok: true });
    const afterMessage = ctx.settings.get().maxBodyBytes;
    expect(afterMessage).toBeLessThan(5 * 1024 * 1024);
    chromeMock.storage.onChanged.emit({ [SETTINGS_STORAGE_KEY]: { newValue: { maxBodyBytes: 4096 } } }, 'local');
    expect(ctx.settings.get().maxBodyBytes).toBeGreaterThanOrEqual(afterMessage);
    chromeMock.storage.onChanged.emit({ [SETTINGS_STORAGE_KEY]: { newValue: undefined } }, 'local');
    expect(ctx.settings.get().maxBodyBytes).toBe(5 * 1024 * 1024); // removed -> defaults
    chromeMock.storage.onChanged.emit({ other: { newValue: { maxBodyBytes: 1 } } }, 'local');
    expect(ctx.settings.get().maxBodyBytes).toBe(5 * 1024 * 1024);
  });
});

describe('CDP capture end to end', () => {
  it('attaches with the documented commands and broadcasts capture-state', async () => {
    await boot();
    expect(await request({ type: 'capture/start', tabId: 1 })).toEqual({ ok: true });
    expect(mock.attachCalls).toEqual([1]);
    const methods = mock.commands.map(c => c.method);
    expect(methods).toEqual(['Network.enable', 'Target.setAutoAttach']);
    expect(mock.commands[0].params).toEqual({
      maxResourceBufferSize: ctx.settings.get().cdpMaxResourceBufferSize,
      maxTotalBufferSize: ctx.settings.get().cdpMaxTotalBufferSize,
      maxPostDataSize: ctx.settings.get().maxBodyBytes,
    });
    expect(mock.commands[1].params).toEqual({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const state = portMessages().filter(m => m.type === 'capture-state').at(-1) as Extract<PortMessage, { type: 'capture-state' }>;
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({ tabId: 1, mode: 'cdp' });
    expect(mock.session[CAPTURE_STATE_KEY]).toBeTruthy();
  });

  it('captures a request, reads the body through the budget, stores it and broadcasts only {id, summary}', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    mock.bodies['1.1'] = { body: '<html>hello</html>', base64Encoded: false };
    emitCdp(1, fixture('simple-get'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      const rows = await listExchangesPage({ limit: 10 });
      expect(rows[0]?.responseBodyState).toBe('captured');
    });
    const [row] = await listExchangesPage({ limit: 10 });
    const stored = (await getExchange(row.id))!;
    expect(stored.responseBody).toMatchObject({ state: 'captured', size: 18 });
    const body = (await getBody(stored.responseBody.bodyId!))!;
    expect(new TextDecoder().decode(body.data)).toBe('<html>hello</html>');
    const exchangeMessages = portMessages().filter(m => m.type === 'exchange') as Extract<PortMessage, { type: 'exchange' }>[];
    expect(exchangeMessages.length).toBeGreaterThan(0);
    for (const m of exchangeMessages) expect(Object.keys(m).sort()).toEqual(['id', 'summary', 'type']);
    expect(JSON.stringify(exchangeMessages)).not.toContain('<html>');
    expect(mock.commands.some(c => c.method === 'Network.getResponseBody' && c.params.requestId === '1.1')).toBe(true);
  });

  it('skips the body read for oversized responses (decoded size from dataReceived)', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    emitCdp(1, fixture('too-large'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      expect((await listExchangesPage({ limit: 10 }))[0]?.responseBodyState).toBe('skipped-too-large');
    });
    expect(mock.commands.some(c => c.method === 'Network.getResponseBody')).toBe(false);
  });

  it('one extension-wide budget: body reads of different tabs never exceed maxConcurrentBodyReads', async () => {
    mock.local[SETTINGS_STORAGE_KEY] = { maxConcurrentBodyReads: 1 };
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    await request({ type: 'capture/start', tabId: 2 });
    let running = 0;
    let peak = 0;
    chromeMock.debugger.sendCommand.mockImplementation(async (_t: any, method: string) => {
      if (method !== 'Network.getResponseBody') return {};
      running++;
      peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 20));
      running--;
      return { body: 'x', base64Encoded: false };
    });
    emitCdp(1, fixture('simple-get'));
    emitCdp(2, fixture('simple-get'));
    emitCdp(2, fixture('post-with-postdata'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      const rows = await listExchangesPage({ limit: 10 });
      expect(rows.filter(r => r.responseBodyState === 'captured')).toHaveLength(3);
    }, { timeout: 3000 });
    expect(ctx.settings.get().maxConcurrentBodyReads).toBe(1);
    expect(peak).toBe(1);
  });

  it('records body read errors (evicted buffer)', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    chromeMock.debugger.sendCommand.mockImplementation(async (_t: any, method: string) => {
      if (method === 'Network.getResponseBody') throw new Error('No resource with given identifier found');
      return {};
    });
    emitCdp(1, fixture('simple-get'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      expect((await listExchangesPage({ limit: 10 }))[0]?.responseBodyState).toBe('unavailable-evicted');
    });
  });

  it('enables Network on child targets and flags their rows', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    mock.commands.length = 0;
    chromeMock.debugger.onEvent.emit({ tabId: 1 }, 'Target.attachedToTarget',
      { sessionId: 'child-1', targetInfo: { type: 'iframe', targetId: 't' }, waitingForDebugger: false });
    await settle();
    expect(mock.commands).toContainEqual({ target: { tabId: 1, sessionId: 'child-1' }, method: 'Network.enable',
      params: expect.any(Object) });
    emitCdp(1, fixture('child-session').filter(e => e.sessionId === 'child-1'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      const rows = await listExchangesPage({ limit: 10 });
      expect(rows.some(r => r.flags.includes('child-target'))).toBe(true);
    });
  });

  it('canceled_by_user: ends the recording, writes a gap row and NEVER re-attaches', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const [{ recordingId }] = await states();
    chromeMock.debugger.onDetach.emit({ tabId: 1 }, 'canceled_by_user');
    await settle();
    expect(await states()).toEqual([{ tabId: 1, mode: 'off', canceledByUser: true, lastError: 'Debugger detached: canceled_by_user' }]);
    await ctx.writer.flush();
    const rows = await listExchangesPage({ limit: 10 });
    expect(rows.filter(r => r.kind === 'capture-gap')).toHaveLength(1);
    const recordings = await listRecordings();
    expect(recordings.find(r => r.id === recordingId)).toMatchObject({ endReason: 'canceled_by_user' });
    // late events and a fresh SW boot must not re-attach
    emitCdp(1, fixture('simple-get'));
    expect(mock.attachCalls).toEqual([1]);
    await ctx.writer.close();
    startBackground();
    await getBackground()!.init;
    expect(mock.attachCalls).toEqual([1]);
    expect(await states()).toEqual([expect.objectContaining({ tabId: 1, mode: 'off', canceledByUser: true })]);
  });

  it('target_closed ends the recording without a gap row', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    chromeMock.debugger.onDetach.emit({ tabId: 1 }, 'target_closed');
    await settle();
    expect(await states()).toEqual([]);
    await ctx.writer.flush();
    expect((await listExchangesPage({ limit: 10 })).filter(r => r.kind === 'capture-gap')).toHaveLength(0);
  });

  it('stop detaches and marks unfinished requests incomplete', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    emitCdp(1, fixture('simple-get').slice(0, 1)); // request started, never finished
    await settle();
    expect(await request({ type: 'capture/stop', tabId: 1 })).toEqual({ ok: true });
    expect(mock.detachCalls).toEqual([1]);
    await ctx.writer.flush();
    const [row] = await listExchangesPage({ limit: 10 });
    expect(row.flags).toContain('incomplete');
    expect(await states()).toEqual([]);
  });

  it('attach failure is reported and leaves no state behind', async () => {
    await boot();
    chromeMock.debugger.attach.mockRejectedValueOnce(new Error('Cannot attach to this target.'));
    const result = await request({ type: 'capture/start', tabId: 1 });
    expect(result).toEqual({ ok: false, error: 'Cannot attach to this target.' });
    expect(await states()).toEqual([]);
    expect(ctx.manager.registry.currentMode(1)).toBe('off');
  });

  it('popups of a cdp-recorded tab are recorded and flagged popup', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    chromeMock.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: 1, tabId: 2 });
    await settle();
    expect((await states()).map(s => s.tabId).sort()).toEqual([1, 2]);
    emitCdp(2, fixture('simple-get'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      expect((await listExchangesPage({ limit: 10 }))[0]?.flags).toContain('popup');
    });
    chromeMock.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: 3, tabId: 9 }); // 3 is not recorded
    await settle();
    expect((await states()).map(s => s.tabId).sort()).toEqual([1, 2]);
  });

  it('a tab opened from a webRequest-recorded tab is recorded in webRequest mode too', async () => {
    await boot();
    mock.hostPermission = true;
    await request({ type: 'capture/start', tabId: 1, mode: 'webRequest' });
    chromeMock.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: 1, tabId: 2 });
    await settle();
    const child = (await states()).find(s => s.tabId === 2);
    expect(child).toMatchObject({ tabId: 2, mode: 'webRequest' });
  });

  it('history/clear wipes the store and broadcasts cleared', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    emitCdp(1, fixture('loading-failed'));
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      expect(await listExchangesPage({ limit: 10 })).toHaveLength(1);
    });
    expect(await request({ type: 'history/clear' })).toEqual({ ok: true });
    expect(await listExchangesPage({ limit: 10 })).toHaveLength(0);
    expect(portMessages()).toContainEqual({ type: 'cleared' });
    expect((await listRecordings()).length).toBe(1); // the active recording survives
  });
});

describe('collector switching', () => {
  it('cdp -> webRequest keeps requests separate and flags ambiguity; owned requests are not mixed', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    // a request starts under cdp...
    emitCdp(1, fixture('simple-get').slice(0, 1));
    await settle();
    // ...the user switches collectors mid-flight
    expect(await request({ type: 'capture/start', tabId: 1, mode: 'webRequest' })).toEqual({ ok: true });
    expect((await states())[0]).toMatchObject({ tabId: 1, mode: 'webRequest' });
    expect(mock.detachCalls).toEqual([1]);
    // late cdp events of the old request are dropped (debugger is gone); webRequest sees the tail of it
    const wr = chromeMock.webRequest;
    const now = Date.now();
    wr.onHeadersReceived.listeners[0]({ requestId: 'W1', url: 'https://app.example.test/index.html', method: 'GET', tabId: 1, timeStamp: now + 5, statusCode: 200, responseHeaders: [] });
    wr.onCompleted.listeners[0]({ requestId: 'W1', url: 'https://app.example.test/index.html', method: 'GET', tabId: 1, timeStamp: now + 6, statusCode: 200 });
    // and a request that starts under webRequest is a normal row
    wr.onBeforeRequest.listeners[0]({ requestId: 'W2', url: 'https://app.example.test/new', method: 'GET', tabId: 1, timeStamp: Date.now() + 10, type: 'xmlhttprequest' });
    wr.onCompleted.listeners[0]({ requestId: 'W2', url: 'https://app.example.test/new', method: 'GET', tabId: 1, timeStamp: Date.now() + 12, statusCode: 200 });
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      expect(await listExchangesPage({ limit: 10 })).toHaveLength(3);
    });
    const rows = await listExchangesPage({ limit: 10 });
    const cdpRow = rows.find(r => r.source === 'cdp')!;
    const orphan = rows.find(r => r.source === 'webRequest' && r.flags.includes('ambiguous-collector'))!;
    const normal = rows.find(r => r.source === 'webRequest' && !r.flags.includes('ambiguous-collector'))!;
    expect(cdpRow.flags).toContain('incomplete');
    expect(orphan).toBeTruthy();
    expect(normal.url).toBe('https://app.example.test/new');
    expect(new Set([cdpRow.id, orphan.id, normal.id]).size).toBe(3);
  });

  it('webRequest events are ignored for tabs in cdp mode and for tabId -1', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const wr = chromeMock.webRequest;
    wr.onBeforeRequest.listeners[0]({ requestId: 'X', url: 'https://a.test/', method: 'GET', tabId: 1, timeStamp: Date.now() + 1 });
    wr.onBeforeRequest.listeners[0]({ requestId: 'Y', url: 'https://a.test/', method: 'GET', tabId: -1, timeStamp: Date.now() + 1 });
    await settle();
    await ctx.writer.flush();
    expect(await listExchangesPage({ limit: 10 })).toHaveLength(0);
  });
});

describe('recovery after a service worker restart', () => {
  it('re-attaches recorded cdp tabs, writes a capture-gap row, and drops closed tabs', async () => {
    const lastEventAt = Date.now() - 60_000;
    mock.session[CAPTURE_STATE_KEY] = [
      { tabId: 1, mode: 'cdp', recordingId: 'old-rec', since: lastEventAt - 1000, lastEventAt },
      { tabId: 5, mode: 'cdp', recordingId: 'gone-rec', since: lastEventAt - 1000, lastEventAt },
      { tabId: 2, mode: 'off', canceledByUser: true, lastError: 'Debugger detached: canceled_by_user' },
    ];
    mock.targets = [{ type: 'page', id: 'a', tabId: 1, attached: false, title: '', url: '' },
      { type: 'page', id: 'b', tabId: 2, attached: false, title: '', url: '' }];
    mock.existingTabs = new Set([1, 2]);
    await boot();
    expect(mock.attachCalls).toEqual([1]);
    const tabs = await states();
    expect(tabs.map(t => [t.tabId, t.mode]).sort()).toEqual([[1, 'cdp'], [2, 'off']]);
    expect(tabs.find(t => t.tabId === 1)!.recordingId).not.toBe('old-rec');
    expect(tabs.find(t => t.tabId === 2)).toMatchObject({ canceledByUser: true });
    await ctx.writer.flush();
    const gaps = (await listExchangesPage({ limit: 10 })).filter(r => r.kind === 'capture-gap');
    expect(gaps).toHaveLength(2); // one per tab that was recording, including the closed one
    const gap = (await getExchange(`gap:old-rec:${lastEventAt}`))!;
    expect(gap.gap).toMatchObject({ reason: 'service worker restarted', from: lastEventAt });
    expect(gap.gap!.to).toBeGreaterThanOrEqual(lastEventAt);
    const recordings = await listRecordings();
    expect(recordings.find(r => r.id === 'old-rec')).toMatchObject({ endReason: 'service worker restarted' });
    expect(recordings.find(r => r.id === 'gone-rec')).toMatchObject({ endReason: 'tab closed' });
  });

  it('finalizes unfinished rows of the interrupted recording', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const [{ recordingId }] = await states();
    // Fresh wall time: boot runs the retention sweep, which would delete the 2023 timestamps of the fixture.
    const [started] = fixture('simple-get');
    started.params.wallTime = Date.now() / 1000;
    emitCdp(1, [started]);
    await settle();
    await ctx.writer.flush();
    const saved = JSON.parse(JSON.stringify(mock.session[CAPTURE_STATE_KEY]));
    await ctx.writer.close();
    // simulated SW restart: new worker, same storage
    installChromeKeepingStorage(saved);
    mock.targets = [{ type: 'page', id: 'a', tabId: 1, attached: true, title: '', url: '' }];
    await boot();
    const rows = await listExchangesPage({ limit: 10 });
    const interrupted = rows.find(r => r.kind === 'exchange')!;
    expect(interrupted.flags).toContain('incomplete');
    expect((await getExchange(interrupted.id))!.recordingId).toBe(recordingId);
    expect(rows.some(r => r.kind === 'capture-gap')).toBe(true);
  });
});

// ---- review fix round 1 --------------------------------------------------------

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const startedAt = () => Date.now() / 1000; // fresh wall time: the boot retention sweep would delete 2023 fixtures

describe('start/stop races (per-tab mutex)', () => {
  it('concurrent start(tabId) attaches once, both succeed and the registry stays on cdp', async () => {
    await boot();
    chromeMock.debugger.attach.mockImplementation(async ({ tabId }: { tabId: number }) => {
      mock.attachCalls.push(tabId);
      await sleep(30);
      mock.attached.push(tabId);
    });
    const [a, b] = await Promise.all([request({ type: 'capture/start', tabId: 1 }), request({ type: 'capture/start', tabId: 1 })]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(mock.attachCalls).toEqual([1]);
    expect(ctx.manager.registry.currentMode(1)).toBe('cdp');
    expect((await states()).map(s => s.tabId)).toEqual([1]);
    const [start, ...rest] = fixture('loading-failed');
    start.params.wallTime = startedAt();
    emitCdp(1, [start, ...rest]);
    await vi.waitFor(async () => {
      await ctx.writer.flush();
      expect(await listExchangesPage({ limit: 10 })).toHaveLength(1); // events are NOT dropped
    });
  });

  it('a failed attach reverts only its own mode change; the queued second start then succeeds', async () => {
    await boot();
    chromeMock.debugger.attach.mockImplementationOnce(async () => { await sleep(20); throw new Error('Cannot attach to this target.'); });
    const [a, b] = await Promise.all([request({ type: 'capture/start', tabId: 1 }), request({ type: 'capture/start', tabId: 1 })]);
    expect(a).toEqual({ ok: false, error: 'Cannot attach to this target.' });
    expect(b).toEqual({ ok: true });
    expect(ctx.manager.registry.currentMode(1)).toBe('cdp');
  });

  it('stop during attach waits for it, then detaches (no half-attached debugger left behind)', async () => {
    await boot();
    const gate = deferred();
    chromeMock.debugger.attach.mockImplementation(async ({ tabId }: { tabId: number }) => {
      mock.attachCalls.push(tabId);
      await gate.promise;
      mock.attached.push(tabId);
    });
    const starting = request({ type: 'capture/start', tabId: 1 });
    await sleep(5);
    let stopped = false;
    const stopping = request({ type: 'capture/stop', tabId: 1 }).then(r => { stopped = true; return r; });
    await sleep(15);
    expect(stopped).toBe(false);
    gate.resolve();
    expect(await starting).toEqual({ ok: true });
    expect(await stopping).toEqual({ ok: true });
    expect(mock.detachCalls).toEqual([1]);
    expect(mock.attached).toEqual([]);
    expect(await states()).toEqual([]);
    expect(ctx.manager.cdp.has(1)).toBe(false);
    expect(ctx.manager.registry.currentMode(1)).toBe('off');
  });

  it('CdpSource.stop waits for an attach in flight even when called directly', async () => {
    await boot();
    const gate = deferred();
    chromeMock.debugger.attach.mockImplementation(async ({ tabId }: { tabId: number }) => { await gate.promise; mock.attached.push(tabId); });
    const starting = ctx.manager.cdp.start(1, { recordingId: 'r' });
    await sleep(5);
    const stopping = ctx.manager.cdp.stop(1);
    gate.resolve();
    await starting;
    await stopping;
    expect(mock.detachCalls).toEqual([1]);
    expect(ctx.manager.cdp.has(1)).toBe(false);
  });
});

describe('body budget reservation', () => {
  it('request-body reads and unknown-size cache hits reserve maxBodyBytes; a known size reserves the decoded size', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const max = ctx.settings.get().maxBodyBytes;
    let gate = deferred();
    chromeMock.debugger.sendCommand.mockImplementation(async (_t: unknown, method: string) => {
      if (method === 'Network.getResponseBody' || method === 'Network.getRequestPostData') {
        await gate.promise;
        return { body: 'x', postData: 'x', base64Encoded: false };
      }
      return {};
    });
    const used = () => ctx.manager.budget().stats.usedBytes;
    const phase = async (events: Array<{ method: string; params: any }>, expected: number) => {
      gate = deferred();
      emitCdp(1, events);
      await vi.waitFor(() => expect(used()).toBe(expected));
      gate.resolve();
      await vi.waitFor(() => expect(used()).toBe(0));
    };
    await phase(fixture('post-haspostdata-only').slice(0, 1), BodyBudget.cost(max)); // request body, size unknown
    await phase(fixture('revalidation-304'), BodyBudget.cost(max)); // cache revalidation: no dataReceived
    await phase(fixture('simple-get'), BodyBudget.cost(1000)); // decoded size known from dataReceived
  });

  it('Network.enable limits the inlined post data to maxBodyBytes for the tab and its children', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    chromeMock.debugger.onEvent.emit({ tabId: 1 }, 'Target.attachedToTarget',
      { sessionId: 'child-1', targetInfo: { type: 'iframe' }, waitingForDebugger: false });
    await settle();
    const enables = mock.commands.filter(c => c.method === 'Network.enable');
    expect(enables).toHaveLength(2);
    for (const c of enables) expect(c.params.maxPostDataSize).toBe(ctx.settings.get().maxBodyBytes);
  });
});

describe('capture ending while work is in flight', () => {
  it('a body that resolves after detach is not stored as an orphan', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const gate = deferred();
    chromeMock.debugger.sendCommand.mockImplementation(async (target: unknown, method: string, params: unknown) => {
      mock.commands.push({ target, method, params });
      if (method === 'Network.getResponseBody') { await gate.promise; return { body: 'late body', base64Encoded: false }; }
      return {};
    });
    const events = fixture('simple-get');
    events[0].params.wallTime = startedAt();
    emitCdp(1, events);
    await vi.waitFor(() => expect(mock.commands.some(c => c.method === 'Network.getResponseBody')).toBe(true));
    chromeMock.debugger.onDetach.emit({ tabId: 1 }, 'canceled_by_user');
    await settle();
    gate.resolve();
    await settle();
    await ctx.writer.flush();
    const rows = (await listExchangesPage({ limit: 10 })).filter(r => r.kind === 'exchange');
    expect(rows).toHaveLength(1);
    expect(await getBody(`${rows[0].id}:response`)).toBeUndefined();
    expect(await ctx.writer.getBodyBytes()).toBe(0);
    expect((await getExchange(rows[0].id))!.responseBody.state).toBe('error');
  });

  it.each(['onDetach first', 'onRemoved first'])('tab closed: %s leaves no state behind', async order => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const detach = () => chromeMock.debugger.onDetach.emit({ tabId: 1 }, 'target_closed');
    const removed = () => chromeMock.tabs.onRemoved.emit(1);
    if (order === 'onDetach first') { detach(); removed(); } else { removed(); detach(); }
    await settle();
    await sleep(30);
    expect(await states()).toEqual([]);
    expect(ctx.manager.cdp.has(1)).toBe(false);
    expect(ctx.manager.registry.knows(1)).toBe(false); // the late stop must not re-create the timeline
    expect(ctx.manager.registry.currentMode(1)).toBe('off');
    await ctx.writer.flush();
    expect((await listRecordings()).filter(r => r.tabId === 1).every(r => r.endedAt !== undefined)).toBe(true);
  });

  it('Target.detachedFromTarget finalizes the requests of that child immediately', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    chromeMock.debugger.onEvent.emit({ tabId: 1 }, 'Target.attachedToTarget',
      { sessionId: 'child-1', targetInfo: { type: 'iframe' }, waitingForDebugger: false });
    await settle();
    emitCdp(1, [{ sessionId: 'child-1', method: 'Network.requestWillBeSent', params: {
      requestId: 'c1', wallTime: startedAt(), type: 'Fetch',
      request: { url: 'https://widget.example.test/x', method: 'GET', headers: {} } } }]);
    await settle();
    expect(ctx.manager.registry.owns('cdp', 1, 'child-1:c1')).toBe(true);
    chromeMock.debugger.onEvent.emit({ tabId: 1 }, 'Target.detachedFromTarget', { sessionId: 'child-1' });
    await settle();
    await ctx.writer.flush();
    const [row] = (await listExchangesPage({ limit: 10 })).filter(r => r.kind === 'exchange');
    expect(row.flags).toEqual(expect.arrayContaining(['child-target', 'incomplete']));
    expect((await getExchange(row.id))!.endedAt).toBeDefined();
    expect(ctx.manager.registry.owns('cdp', 1, 'child-1:c1')).toBe(false);
  });
});

describe('auto-attach policy', () => {
  it('records the tab own iframes and dedicated workers but never service or shared workers', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    mock.commands.length = 0;
    for (const type of ['iframe', 'worker', 'service_worker', 'shared_worker']) {
      chromeMock.debugger.onEvent.emit({ tabId: 1 }, 'Target.attachedToTarget',
        { sessionId: `s-${type}`, targetInfo: { type }, waitingForDebugger: true });
    }
    await settle();
    const enabled = (type: string) => mock.commands.some(c => c.method === 'Network.enable' && c.target.sessionId === `s-${type}`);
    expect(enabled('iframe')).toBe(true);
    expect(enabled('worker')).toBe(true);
    for (const type of ['service_worker', 'shared_worker']) {
      expect(enabled(type)).toBe(false);
      // it is resumed (not left paused) and then released
      expect(mock.commands).toContainEqual({ target: { tabId: 1, sessionId: `s-${type}` }, method: 'Runtime.runIfWaitingForDebugger', params: undefined });
      expect(mock.commands).toContainEqual({ target: { tabId: 1 }, method: 'Target.detachFromTarget', params: { sessionId: `s-${type}` } });
    }
  });
});

describe('collector claims are released', () => {
  it('on stop', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    emitCdp(1, [fixture('simple-get')[0]]);
    await settle();
    expect(ctx.manager.registry.claimCount).toBe(1);
    await request({ type: 'capture/stop', tabId: 1 });
    expect(ctx.manager.registry.claimCount).toBe(0);
  });

  it('when the stale sweep gives up on a request', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const real = Date.now();
    const [first] = fixture('simple-get');
    emitCdp(1, [first]);
    await settle();
    expect(ctx.manager.registry.claimCount).toBe(1);
    const spy = vi.spyOn(Date, 'now').mockReturnValue(real + 200_000);
    try {
      emitCdp(1, [{ ...first, params: { ...first.params, requestId: 'other' } }]);
      await settle();
    } finally { spy.mockRestore(); }
    expect(ctx.manager.registry.claimCount).toBe(1); // only 'other' is still owned
    expect(ctx.manager.registry.owns('cdp', 1, 'main:other')).toBe(true);
  });
});

describe('settings boot race', () => {
  it('the boot load does not overwrite a newer storage.onChanged value', async () => {
    const gate = deferred();
    chromeMock.storage.local.get = vi.fn(async (k: string) => { await gate.promise; return { [k]: { maxBodyBytes: 1000 } }; });
    ctx = startBackground();
    chromeMock.storage.onChanged.emit({ [SETTINGS_STORAGE_KEY]: { newValue: { maxBodyBytes: 4096 } } }, 'local');
    gate.resolve();
    await ctx.init;
    expect(ctx.settings.get().maxBodyBytes).toBe(4096);
  });
});

describe('host permission revoked', () => {
  it('webRequest tabs go to off with lastError and the state is broadcast', async () => {
    await boot();
    expect(await request({ type: 'capture/start', tabId: 1, mode: 'webRequest' })).toEqual({ ok: true });
    const wr = chromeMock.webRequest;
    wr.onBeforeRequest.listeners[0]({ requestId: 'P1', url: 'https://a.test/', method: 'GET', tabId: 1, timeStamp: Date.now() + 1 });
    await settle();
    port.postMessage.mockClear();
    mock.hostPermission = false;
    chromeMock.permissions.onRemoved.emit({ origins: ['<all_urls>'] });
    await settle();
    const tabs = await states();
    expect(tabs).toEqual([{ tabId: 1, mode: 'off', lastError: expect.stringMatching(/revoked/) }]);
    const broadcast = portMessages().filter(m => m.type === 'capture-state').at(-1) as Extract<PortMessage, { type: 'capture-state' }>;
    expect(broadcast.tabs).toEqual(tabs);
    expect(ctx.manager.registry.currentMode(1)).toBe('off');
    await ctx.writer.flush();
    const [row] = (await listExchangesPage({ limit: 10 })).filter(r => r.kind === 'exchange');
    expect(row.flags).toContain('incomplete');
    expect((await listRecordings())[0]).toMatchObject({ endReason: 'host permission revoked' });
  });

  it('is ignored while <all_urls> is still granted, for other permissions and for cdp tabs', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1, mode: 'webRequest' });
    await request({ type: 'capture/start', tabId: 2 });
    chromeMock.permissions.onRemoved.emit({ origins: ['https://x.test/*'] }); // still granted overall
    chromeMock.permissions.onRemoved.emit({ permissions: ['tabs'] });
    await settle();
    expect((await states()).map(s => s.mode).sort()).toEqual(['cdp', 'webRequest']);
    mock.hostPermission = false;
    chromeMock.permissions.onRemoved.emit({ origins: ['<all_urls>'] });
    await settle();
    expect((await states()).find(s => s.tabId === 2)).toMatchObject({ mode: 'cdp' });
    expect((await states()).find(s => s.tabId === 1)).toMatchObject({ mode: 'off' });
  });
});

describe('open gaps survive a service worker restart', () => {
  it('a gap opened by a debugger detach is persisted, restored and closed when the tab is recorded again', async () => {
    await boot();
    await request({ type: 'capture/start', tabId: 1 });
    const [{ recordingId }] = await states();
    chromeMock.debugger.onDetach.emit({ tabId: 1 }, 'canceled_by_user');
    await settle();
    await ctx.manager.idle();
    const gaps = mock.session[CAPTURE_GAPS_KEY] as Array<{ recordingId: string; tabId: number; from: number }>;
    expect(gaps).toEqual([expect.objectContaining({ recordingId, tabId: 1 })]);
    const gapId = `gap:${recordingId}:${gaps[0].from}`;
    await ctx.writer.flush();
    expect((await getExchange(gapId))!.gap!.to).toBeUndefined();
    const saved = JSON.parse(JSON.stringify(mock.session));
    await ctx.writer.close();

    installChrome(); // the worker restarts, storage.session survives
    Object.assign(mock.session, saved);
    mock.targets = [{ type: 'page', id: 'a', tabId: 1, attached: false, title: '', url: '' }];
    await boot();
    expect(await request({ type: 'capture/start', tabId: 1 })).toEqual({ ok: true });
    await ctx.writer.flush();
    expect((await getExchange(gapId))!.gap!.to).toBeGreaterThanOrEqual(gaps[0].from);
    await ctx.manager.idle();
    expect(mock.session[CAPTURE_GAPS_KEY]).toEqual([]);
  });
});

function installChromeKeepingStorage(saved: unknown): void {
  installChrome();
  mock.session[CAPTURE_STATE_KEY] = saved;
}
