import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DB_NAME, openDb } from '../../shared/db';
import { HISTORY_PORT, type PortMessage, type RequestMap } from '../../shared/messages';
import type { RepeaterRun, RepeaterRunStatus } from '../../shared/model';
import { startBackground } from '../index';
import { sweepSessionRules } from './rules';
import { recoverPendingRuns } from './store';

const contains = vi.fn();
const isRegexSupported = vi.fn();
const getSessionRules = vi.fn();
const updateSessionRules = vi.fn();
const fetchMock = vi.fn();
const broadcast = vi.fn();
const request = {
  tabId: 'editor', raw: 'GET /data HTTP/1.1\r\nHost: host.test\r\n\r\n',
  target: { scheme: 'https', host: 'host.test' } as const,
};

beforeEach(async () => {
  vi.resetAllMocks();
  await deleteDB(DB_NAME);
  contains.mockResolvedValue(true);
  isRegexSupported.mockResolvedValue({ isSupported: true });
  vi.stubGlobal('chrome', {
    runtime: { id: 'fixture' },
    permissions: { contains }, declarativeNetRequest: { getSessionRules, updateSessionRules, isRegexSupported },
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

it('sweeps every session rule, including IDs outside the reserved range, and only when there are rules', async () => {
  getSessionRules.mockResolvedValueOnce([{ id: 3 }, { id: 100001 }]).mockResolvedValueOnce([]);
  await sweepSessionRules();
  await sweepSessionRules();
  expect(updateSessionRules.mock.calls).toEqual([[{ removeRuleIds: [3, 100001] }]]);
});

it('recovers only earlier pending runs and broadcasts each committed change once', async () => {
  const db = await openDb();
  const row = (id: string, createdAt: number, status: RepeaterRunStatus): RepeaterRun => ({
    id, createdAt, status, tabId: 'editor', method: 'GET', url: 'https://host.test/data',
    requestRaw: request.raw, lintIssues: [],
  });
  try {
    const rows = [row('one', 1, 'pending'), row('two', 9, 'pending'), row('three', 9, 'completed'),
      row('four', 10, 'pending'), row('five', 11, 'pending')];
    await Promise.all(rows.map(run => db.add('repeaterRuns', run)));
    await recoverPendingRuns(10, broadcast);
    await recoverPendingRuns(10, broadcast);
    for (const run of rows.slice(0, 2)) {
      expect(await db.get('repeaterRuns', run.id)).toEqual({
        ...run, endedAt: 10, status: 'outcome-unknown', error: 'Service worker restarted during send; not retried',
      });
      expect(broadcast).toHaveBeenCalledWith({
        type: 'repeater-run', runId: run.id, tabId: run.tabId, status: 'outcome-unknown',
      });
    }
    for (const run of rows.slice(2)) expect(await db.get('repeaterRuns', run.id)).toEqual(run);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

const sender = { id: 'fixture', origin: 'chrome-extension://fixture' };
/** A chrome mock with every API startBackground touches; `settingsGet` lets a test stall the settings load. */
function mockChrome(settingsGet: () => Promise<Record<string, unknown>> = async () => ({})) {
  const event = () => ({ addListener: vi.fn() });
  const onMessage = event();
  const onConnect = event();
  const api = {
    ...chrome,
    runtime: { id: sender.id, onMessage, onConnect },
    storage: { local: { get: settingsGet }, session: { get: async () => ({}), set: vi.fn() }, onChanged: event() },
    debugger: { getTargets: async () => [], onEvent: event(), onDetach: event() },
    permissions: { contains, onRemoved: event() },
    webRequest: { onBeforeRequest: event(), onSendHeaders: event(), onHeadersReceived: event(),
      onBeforeRedirect: event(), onCompleted: event(), onErrorOccurred: event() },
    webNavigation: { onCreatedNavigationTarget: event() }, tabs: { onRemoved: event() },
  };
  vi.stubGlobal('chrome', api);
  return { api, onMessage, onConnect, event };
}
const pendingRun = (id: string) => ({ id, tabId: 'editor', status: 'pending' as const, createdAt: 1,
  method: 'GET', url: 'https://host.test/data', requestRaw: request.raw, lintIssues: [] });
const sendThroughListener = (onMessage: { addListener: ReturnType<typeof vi.fn> }) =>
  new Promise<RequestMap['repeater/send']['response']>(resolve => {
    expect(onMessage.addListener.mock.calls[0][0]({ ...request, type: 'repeater/send' }, sender, resolve)).toBe(true);
  });

it('boot with a live rule and a pending run: the rule is removed, the run becomes outcome-unknown, nothing is fetched', async () => {
  mockChrome();
  getSessionRules.mockResolvedValue([{ id: 100000 }]);
  updateSessionRules.mockResolvedValue(undefined);
  const db = await openDb();
  await db.add('repeaterRuns', pendingRun('crashed'));
  const ctx = startBackground();
  try {
    await ctx.init;
    expect(updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [100000] });
    expect(await db.get('repeaterRuns', 'crashed')).toMatchObject({
      status: 'outcome-unknown', error: 'Service worker restarted during send; not retried',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    await ctx.writer.close();
    db.close();
  }
});

it('starts the rule sweep right after listener registration, not behind settings load or capture recovery', async () => {
  let loadSettings!: () => void;
  const settingsGate = new Promise<void>(resolve => { loadSettings = resolve; });
  const { onMessage } = mockChrome(async () => { await settingsGate; return {}; });
  getSessionRules.mockResolvedValue([{ id: 7 }]);
  const ctx = startBackground();
  try {
    // Synchronously after startup: the sweep has begun although settings are still loading.
    expect(getSessionRules).toHaveBeenCalledTimes(1);
    expect(onMessage.addListener).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [7] }));
    loadSettings();
    await ctx.init;
  } finally {
    loadSettings();
    await ctx.init;
    await ctx.writer.close();
  }
});

it('a failed boot sweep still lets the worker start, but every send retries it and is blocked while it fails', async () => {
  const { onMessage } = mockChrome();
  getSessionRules.mockRejectedValue(new Error('dnr unavailable'));
  fetchMock.mockResolvedValue(new Response('ok'));
  const db = await openDb();
  const ctx = startBackground();
  try {
    await ctx.init;
    expect(getSessionRules).toHaveBeenCalledTimes(1);
    const blocked = await sendThroughListener(onMessage);
    if (!blocked.ok) throw new Error(blocked.error);
    await vi.waitFor(async () => expect((await db.get('repeaterRuns', blocked.runId))?.status).toBe('blocked'));
    expect((await db.get('repeaterRuns', blocked.runId))?.blockReason).toContain('dnr unavailable');
    expect(getSessionRules).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();

    // The retry succeeds: the same send is admitted.
    getSessionRules.mockResolvedValue([]);
    const sent = await sendThroughListener(onMessage);
    if (!sent.ok) throw new Error(sent.error);
    await vi.waitFor(async () => expect((await db.get('repeaterRuns', sent.runId))?.status).toBe('completed'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    await ctx.writer.close();
    db.close();
  }
});

it('boot recovery does not wait for the rule sweep; a send is stored right away but fetched only after the sweep', async () => {
  const { api, onMessage, onConnect, event } = mockChrome();
  let finishSweep!: () => void;
  const sweepGate = new Promise<void>(resolve => { finishSweep = resolve; });
  getSessionRules.mockResolvedValue([{ id: 12 }]);
  updateSessionRules.mockImplementation(async (o: { removeRuleIds?: number[] }) => {
    if (o.removeRuleIds?.includes(12)) await sweepGate;
  });
  fetchMock.mockResolvedValue(new Response('ok'));
  const db = await openDb();
  await db.add('repeaterRuns', { id: 'old', tabId: 'editor', status: 'pending', createdAt: 1,
    method: 'GET', url: 'https://host.test/data', requestRaw: request.raw, lintIssues: [] });
  const ctx = startBackground();
  try {
    const notices: PortMessage[] = [];
    onConnect.addListener.mock.calls[0][0]({
      name: HISTORY_PORT, sender, onDisconnect: event(), postMessage: (m: PortMessage) => notices.push(m),
    });
    const response = new Promise<RequestMap['repeater/send']['response']>(resolve => {
      expect(onMessage.addListener.mock.calls[0][0]({ ...request, type: 'repeater/send' }, sender, resolve)).toBe(true);
    });
    await vi.waitFor(() => expect(updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [12] }));
    // init (settings, capture recovery, run recovery) completes while the sweep is still running.
    await ctx.init;
    const result = await response;
    if (!result.ok) throw new Error(result.error);
    expect((await db.get('repeaterRuns', 'old'))?.status).toBe('outcome-unknown');
    expect((await db.get('repeaterRuns', result.runId))?.status).toBe('pending');
    // ... but nothing is sent while the sweep is still running.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled();
    finishSweep();
    await vi.waitFor(async () => expect((await db.get('repeaterRuns', result.runId))?.status).toBe('completed'));
    expect(notices.filter(m => m.type === 'repeater-run')).toEqual([
      { type: 'repeater-run', runId: 'old', tabId: 'editor', status: 'outcome-unknown' },
      { type: 'repeater-run', runId: result.runId, tabId: 'editor', status: 'pending' },
      { type: 'repeater-run', runId: result.runId, tabId: 'editor', status: 'completed' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Repeater webRequest listeners are registered synchronously at startup, restricted to non-tab requests.
    for (const name of ['onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect'] as const) {
      const filters = api.webRequest[name].addListener.mock.calls.map((c: unknown[]) => c[1]);
      expect(filters).toContainEqual({ urls: ['<all_urls>'], tabId: -1 });
    }
  } finally {
    finishSweep();
    await ctx.init;
    await ctx.writer.close();
    db.close();
  }
});

it('a boot sweep that never settles does not hold init or any capture handler; the send is stored and refused after the deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const { onMessage } = mockChrome();
  getSessionRules.mockReturnValue(new Promise(() => undefined));
  fetchMock.mockResolvedValue(new Response('ok'));
  const db = await openDb();
  const ctx = startBackground();
  try {
    await ctx.init;
    expect(await ctx.handlers['capture/state']({ type: 'capture/state' }, sender)).toEqual({ ok: true, tabs: [] });
    const sent = await sendThroughListener(onMessage);
    if (!sent.ok) throw new Error(sent.error);
    expect((await db.get('repeaterRuns', sent.runId))?.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(5_100);
    await vi.waitFor(async () => expect((await db.get('repeaterRuns', sent.runId))?.status).toBe('blocked'), { timeout: 2000, interval: 5 });
    expect((await db.get('repeaterRuns', sent.runId))?.blockReason).toContain('DNR cleanup did not complete; send refused');
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await ctx.writer.close();
    db.close();
  }
});
