import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepeaterRun } from '../../shared/model';
import { RunsSync, sortRuns } from './runsSync';

const run = (id: string, over: Partial<RepeaterRun> = {}): RepeaterRun => ({
  id, tabId: 'tab-1', createdAt: 1, status: 'completed', method: 'GET', url: 'https://a.test/',
  requestRaw: '', lintIssues: [], ...over,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
};

function setup(initial: RepeaterRun[] = []) {
  const store = new Map(initial.map(r => [r.id, r]));
  const listRuns = vi.fn(async (tabId: string) => [...store.values()].filter(r => r.tabId === tabId));
  const getRun = vi.fn(async (id: string) => store.get(id));
  const published: { tabId: string | null; runs: RepeaterRun[] }[] = [];
  const errors: (string | null)[] = [];
  const sync = new RunsSync({
    listRuns, getRun,
    onRuns: (tabId, runs) => published.push({ tabId, runs }),
    onLoading: () => {},
    onError: e => errors.push(e),
    coalesceMs: 50,
    pollMs: 1000,
  });
  const last = () => published.at(-1)!;
  return { sync, store, listRuns, getRun, published, errors, last };
}

describe('sortRuns', () => {
  it('orders newest first and breaks ties by id', () => {
    const sorted = sortRuns([run('a', { createdAt: 1 }), run('c', { createdAt: 2 }), run('b', { createdAt: 2 })]);
    expect(sorted.map(r => r.id)).toEqual(['c', 'b', 'a']);
  });
});

describe('RunsSync', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reads the whole list once when a tab is entered', async () => {
    const { sync, listRuns, last } = setup([run('a'), run('b', { createdAt: 5 })]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(listRuns).toHaveBeenCalledTimes(1);
    expect(last().runs.map(r => r.id)).toEqual(['b', 'a']);
    sync.dispose();
  });

  it('re-reads only the run a message names, coalescing a burst', async () => {
    const { sync, store, listRuns, getRun, last } = setup([run('a')]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    store.set('n', run('n', { createdAt: 9, status: 'pending' }));
    sync.notify({ runId: 'n', tabId: 'tab-1' });
    sync.notify({ runId: 'n', tabId: 'tab-1' });
    sync.notify({ runId: 'n', tabId: 'tab-1' });
    await vi.advanceTimersByTimeAsync(49);
    expect(getRun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(getRun).toHaveBeenCalledTimes(1);
    expect(getRun).toHaveBeenCalledWith('n');
    expect(listRuns).toHaveBeenCalledTimes(1); // no full re-read
    expect(last().runs.map(r => r.id)).toEqual(['n', 'a']);
    sync.dispose();
  });

  it('ignores messages for other tabs', async () => {
    const { sync, getRun } = setup([run('a')]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    sync.notify({ runId: 'x', tabId: 'tab-2' });
    await vi.advanceTimersByTimeAsync(500);
    expect(getRun).not.toHaveBeenCalled();
    sync.dispose();
  });

  it('does not add a run that belongs to another tab', async () => {
    const { sync, store, last } = setup([run('a')]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    store.set('z', run('z', { tabId: 'tab-2' }));
    await sync.refresh('z');
    expect(last().runs.map(r => r.id)).toEqual(['a']);
    sync.dispose();
  });

  it('drops a read that finishes after the user moved to another tab', async () => {
    const { sync, getRun, last } = setup([run('a')]);
    const gate = deferred<RepeaterRun | undefined>();
    getRun.mockImplementationOnce(() => gate.promise);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    const refreshing = sync.refresh('late');
    sync.setTab('tab-2');
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve(run('late'));
    await refreshing;
    expect(last()).toEqual({ tabId: 'tab-2', runs: [] });
    sync.dispose();
  });

  it('keeps a single-run update that is newer than a list read that started earlier', async () => {
    const { sync, store, listRuns, last } = setup([run('a', { status: 'pending' })]);
    const gate = deferred<RepeaterRun[]>();
    listRuns.mockImplementationOnce(() => gate.promise);
    sync.setTab('tab-1');
    // the run completes and is read individually while the first list read is still in flight
    store.set('a', run('a', { status: 'completed' }));
    await sync.refresh('a');
    expect(last().runs[0].status).toBe('completed');
    gate.resolve([run('a', { status: 'pending' })]); // stale snapshot
    await vi.advanceTimersByTimeAsync(0);
    expect(last().runs[0].status).toBe('completed');
    sync.dispose();
  });

  it('polls only the pending run, and stops when it completes', async () => {
    const { sync, store, listRuns, getRun } = setup([run('p', { status: 'pending' }), run('done')]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(getRun.mock.calls.map(c => c[0])).toEqual(['p']);
    store.set('p', run('p', { status: 'completed' }));
    await vi.advanceTimersByTimeAsync(1000);
    const calls = getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRun.mock.calls.length).toBe(calls);
    expect(listRuns).toHaveBeenCalledTimes(1);
    sync.dispose();
  });

  it('reads the list again after a reconnect, unless a list read is already running', async () => {
    const { sync, listRuns } = setup([run('a')]);
    sync.setTab('tab-1');
    sync.reconnected(); // the initial connect while the first read runs
    expect(listRuns).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    sync.reconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(listRuns).toHaveBeenCalledTimes(2);
    sync.dispose();
  });

  it('reports read errors and clears them on the next success', async () => {
    const { sync, getRun, errors } = setup([run('a')]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    getRun.mockRejectedValueOnce(new Error('idb closed'));
    await sync.refresh('a');
    expect(errors.at(-1)).toBe('idb closed');
    await sync.refresh('a');
    expect(errors.at(-1)).toBeNull();
    sync.dispose();
  });

  it('stops everything after dispose', async () => {
    const { sync, getRun } = setup([run('a', { status: 'pending' })]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    sync.notify({ runId: 'a', tabId: 'tab-1' });
    sync.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRun).not.toHaveBeenCalled();
  });

  it('surfaces a terminal status from repeater-run when IndexedDB still shows pending, and stops polling', async () => {
    const { sync, getRun, last } = setup([run('a', { status: 'pending' })]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(last().runs[0].status).toBe('pending');

    sync.notify({ runId: 'a', tabId: 'tab-1', status: 'failed' });
    await vi.advanceTimersByTimeAsync(50);
    expect(last().runs[0].status).toBe('failed');
    expect(last().runs[0].error).toContain('IndexedDB');
    expect(last().runs[0].error).toContain('may have reached the server');

    const callsAfterFailure = getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRun.mock.calls.length).toBe(callsAfterFailure);
    sync.dispose();
  });

  it('surfaces a terminal status and stops polling even if getRun rejects when IndexedDB fails', async () => {
    const { sync, getRun, errors, last } = setup([run('a', { status: 'pending' })]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    getRun.mockRejectedValueOnce(new Error('idb unavailable'));

    sync.notify({ runId: 'a', tabId: 'tab-1', status: 'failed' });
    await vi.advanceTimersByTimeAsync(50);
    expect(last().runs[0].status).toBe('failed');
    expect(last().runs[0].error).toContain('may have reached the server');
    expect(errors.at(-1)).toBe('idb unavailable');

    const callsAfterFailure = getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRun.mock.calls.length).toBe(callsAfterFailure);
    sync.dispose();
  });

  it('retains terminal status notices across tab switches and when received on another tab', async () => {
    const { sync, store, getRun, last } = setup([
      run('a', { tabId: 'tab-1', status: 'pending' }),
      run('b', { tabId: 'tab-2', status: 'pending' }),
    ]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);

    sync.notify({ runId: 'a', tabId: 'tab-1', status: 'failed' });
    sync.notify({ runId: 'b', tabId: 'tab-2', status: 'failed' });
    await vi.advanceTimersByTimeAsync(50);
    expect(last().runs[0].status).toBe('failed');

    // Switch to tab-2 (received notice while inactive) -> shows failed without polling
    sync.setTab('tab-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(last().runs[0].status).toBe('failed');
    expect(last().runs[0].error).toContain('may have reached the server');

    // Switch back to tab-1 -> still failed, no polling
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(last().runs[0].status).toBe('failed');
    const calls = getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRun.mock.calls.length).toBe(calls);

    // Once IndexedDB catches up with a durable terminal row, the synthetic notice clears.
    store.set('a', run('a', { tabId: 'tab-1', status: 'completed' }));
    await sync.refresh('a');
    expect(last().runs[0].status).toBe('completed');
    expect(last().runs[0].error).toBeUndefined();
    sync.dispose();
  });

  it('prefers a durable terminal row from listRuns over a synthetic fallback applied during the list read', async () => {
    const { sync, listRuns, getRun, last } = setup([run('a', { status: 'pending' })]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);

    const gate = deferred<RepeaterRun[]>();
    listRuns.mockImplementationOnce(() => gate.promise);
    sync.reconnected();

    getRun.mockRejectedValueOnce(new Error('transient idb read error'));
    sync.notify({ runId: 'a', tabId: 'tab-1', status: 'failed' });
    await vi.advanceTimersByTimeAsync(50);
    expect(last().runs[0].status).toBe('failed');
    expect(last().runs[0].error).toContain('may have reached the server');

    // The in-flight reconnect list read resolves with the durable completed row: it must win over the synthetic row.
    gate.resolve([run('a', { status: 'completed', response: { status: 200, statusText: 'OK', headers: [], headersSource: 'fetch', bodyState: 'none' } })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(last().runs[0].status).toBe('completed');
    expect(last().runs[0].error).toBeUndefined();
    expect(last().runs[0].response?.status).toBe(200);
    sync.dispose();
  });

  it('preserves a durable terminal row from listRuns if a stale getRun later returns pending', async () => {
    const { sync, listRuns, getRun, last } = setup([run('a', { status: 'pending' })]);
    sync.setTab('tab-1');
    await vi.advanceTimersByTimeAsync(0);

    const staleGet = deferred<RepeaterRun | undefined>();
    getRun.mockImplementationOnce(() => staleGet.promise);
    const refreshing = sync.refresh('a');

    listRuns.mockResolvedValueOnce([
      run('a', { status: 'completed', response: { status: 200, statusText: 'OK', headers: [], headersSource: 'fetch', bodyState: 'none' } }),
    ]);
    sync.reconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(last().runs[0].status).toBe('completed');
    expect(last().runs[0].response?.status).toBe(200);

    // Delayed single-run read resolves with stale pending: must not overwrite the durable completed row or restart polling.
    staleGet.resolve(run('a', { status: 'pending' }));
    await refreshing;
    expect(last().runs[0].status).toBe('completed');
    expect(last().runs[0].response?.status).toBe(200);
    const calls = getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRun.mock.calls.length).toBe(calls);
    sync.dispose();
  });
});
