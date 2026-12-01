import { describe, expect, it, vi } from 'vitest';
import type { RepeaterTab } from '../../shared/model';
import { createSendGuard, startSend, type SendDeps } from './sendFlow';

const tab: RepeaterTab = {
  id: 't1', title: 't', order: 0, raw: 'GET / HTTP/1.1\r\nHost: a.test\r\n\r\n',
  target: { scheme: 'https', host: 'a.test' }, createdAt: 1, updatedAt: 1,
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

function deps(over: Partial<SendDeps> = {}) {
  const phases: (string | null)[] = [];
  const d: SendDeps = {
    requestAccess: vi.fn(async () => true),
    isTabOpen: () => true,
    persist: vi.fn(async () => true),
    send: vi.fn(async () => ({ ok: true as const, runId: 'run-1' })),
    onPhase: p => phases.push(p),
    ...over,
  };
  return { d, phases };
}

describe('startSend', () => {
  it('asks for access synchronously, every time, then persists and sends once', async () => {
    const guard = createSendGuard();
    const { d, phases } = deps();
    const pending = startSend(guard, d, tab, 'https://a.test/*');
    expect(d.requestAccess).toHaveBeenCalledTimes(1); // before any await: still inside the click's user gesture
    expect(d.requestAccess).toHaveBeenCalledWith('https://a.test/*');
    await expect(pending).resolves.toEqual({ kind: 'sent', tabId: 't1', runId: 'run-1' });
    expect(d.persist).toHaveBeenCalledWith('t1');
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send).toHaveBeenCalledWith(tab);
    expect(phases).toEqual(['asking', 'sending', null]);
    // a second send re-asks: a grant that was revoked meanwhile is noticed
    await startSend(guard, d, tab, 'https://a.test/*');
    expect(d.requestAccess).toHaveBeenCalledTimes(2);
  });

  it('ignores a second click or Ctrl+Enter while the permission prompt is open', async () => {
    const guard = createSendGuard();
    const prompt = deferred<boolean>();
    const { d } = deps({ requestAccess: vi.fn(() => prompt.promise) });
    const first = startSend(guard, d, tab, 'https://a.test/*');
    expect(first).not.toBeNull();
    expect(startSend(guard, d, tab, 'https://a.test/*')).toBeNull();
    expect(startSend(guard, d, tab, 'https://a.test/*')).toBeNull();
    expect(d.requestAccess).toHaveBeenCalledTimes(1);
    prompt.resolve(true);
    await first;
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(guard.busy).toBe(false);
  });

  it('ignores a second send while the first is waiting for the service worker', async () => {
    const guard = createSendGuard();
    const ack = deferred<{ ok: true; runId: string }>();
    const { d } = deps({ send: vi.fn(() => ack.promise) });
    const first = startSend(guard, d, tab, 'p');
    await vi.waitFor(() => expect(d.send).toHaveBeenCalled());
    expect(startSend(guard, d, tab, 'p')).toBeNull();
    ack.resolve({ ok: true, runId: 'r' });
    await first;
    expect(startSend(guard, d, tab, 'p')).not.toBeNull();
  });

  it('does not send when access is denied, and frees the guard', async () => {
    const guard = createSendGuard();
    const { d } = deps({ requestAccess: vi.fn(async () => false) });
    await expect(startSend(guard, d, tab, 'p')).resolves.toEqual({ kind: 'denied', tabId: 't1' });
    expect(d.send).not.toHaveBeenCalled();
    expect(guard.busy).toBe(false);
  });

  it('reports a failed permission request and frees the guard', async () => {
    const guard = createSendGuard();
    const { d } = deps({ requestAccess: vi.fn(async () => { throw new Error('no gesture'); }) });
    await expect(startSend(guard, d, tab, 'p')).resolves.toEqual({ kind: 'failed', tabId: 't1', error: 'no gesture' });
    expect(d.send).not.toHaveBeenCalled();
    expect(guard.busy).toBe(false);
    const sync = deps({ requestAccess: () => { throw new Error('sync throw'); } });
    await expect(startSend(guard, sync.d, tab, 'p')).resolves.toMatchObject({ kind: 'failed', error: 'sync throw' });
    expect(guard.busy).toBe(false);
  });

  it('does not send for a tab that was closed while the prompt was open', async () => {
    const guard = createSendGuard();
    let open = true;
    const prompt = deferred<boolean>();
    const { d } = deps({ requestAccess: vi.fn(() => prompt.promise), isTabOpen: () => open });
    const pending = startSend(guard, d, tab, 'p');
    open = false;
    prompt.resolve(true);
    await expect(pending).resolves.toEqual({ kind: 'cancelled', tabId: 't1' });
    expect(d.send).not.toHaveBeenCalled();
    expect(guard.busy).toBe(false);
  });

  it('reports a rejection by the service worker and a thrown error, freeing the guard each time', async () => {
    const guard = createSendGuard();
    const rejected = deps({ send: vi.fn(async () => ({ ok: false as const, error: 'blocked' })) });
    await expect(startSend(guard, rejected.d, tab, 'p')).resolves.toEqual({ kind: 'rejected', tabId: 't1', error: 'blocked' });
    expect(guard.busy).toBe(false);
    const thrown = deps({ send: vi.fn(async () => { throw new Error('boom'); }) });
    await expect(startSend(guard, thrown.d, tab, 'p')).resolves.toEqual({ kind: 'failed', tabId: 't1', error: 'boom' });
    expect(guard.busy).toBe(false);
  });

  it('still sends when saving the draft failed (the run keeps its own copy)', async () => {
    const guard = createSendGuard();
    const { d } = deps({ persist: vi.fn(async () => { throw new Error('disk'); }) });
    await expect(startSend(guard, d, tab, 'p')).resolves.toMatchObject({ kind: 'sent' });
  });

  it('reports the tab the send belongs to, so a late answer cannot be applied to another tab', async () => {
    const guard = createSendGuard();
    const ack = deferred<{ ok: true; runId: string }>();
    const { d } = deps({ send: vi.fn(() => ack.promise) });
    const pending = startSend(guard, d, { ...tab, id: 'origin' }, 'p');
    ack.resolve({ ok: true, runId: 'r9' });
    await expect(pending).resolves.toEqual({ kind: 'sent', tabId: 'origin', runId: 'r9' });
  });
});
