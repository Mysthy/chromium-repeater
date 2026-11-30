import { describe, expect, it, vi } from 'vitest';
import { buildGapRow, GAP_RESTART_REASON, onBootHooks, parseSavedState, planRecovery, runBootHooks,
  type SavedCaptureTab } from './recovery';

const NOW = 10_000;
const cdpTab = (over: Partial<SavedCaptureTab> = {}): SavedCaptureTab => ({
  tabId: 1, mode: 'cdp', recordingId: 'rec1', since: 1000, lastEventAt: 4000, ...over,
});

describe('planRecovery', () => {
  it('re-attaches a cdp tab and ALWAYS writes a gap row from lastEventAt to now', () => {
    const actions = planRecovery([cdpTab()], [{ tabId: 1, attached: false }], NOW);
    expect(actions).toContainEqual({
      type: 'write-gap',
      gap: { recordingId: 'rec1', tabId: 1, source: 'cdp', from: 4000, to: NOW, reason: GAP_RESTART_REASON },
    });
    expect(actions).toContainEqual({ type: 'reattach', tabId: 1, alreadyAttached: false, popup: false });
    expect(actions).toContainEqual(expect.objectContaining({ type: 'end-recording', recordingId: 'rec1', endedAt: NOW }));
  });

  it('reports when the debugger session survived the restart', () => {
    const actions = planRecovery([cdpTab()], [{ tabId: 1, attached: true }], NOW);
    expect(actions).toContainEqual({ type: 'reattach', tabId: 1, alreadyAttached: true, popup: false });
  });

  it('never re-attaches a tab the user canceled', () => {
    const saved = [{ tabId: 1, mode: 'off' as const, canceledByUser: true, lastError: 'x' }];
    const actions = planRecovery(saved, [{ tabId: 1, attached: false }], NOW);
    expect(actions.some(a => a.type === 'reattach')).toBe(false);
    expect(actions).toEqual([{ type: 'keep-off', tab: { tabId: 1, mode: 'off', canceledByUser: true, lastError: 'x' } }]);
  });

  it('does not re-attach even if a recording tab carries canceledByUser', () => {
    const actions = planRecovery([cdpTab({ canceledByUser: true })], [{ tabId: 1, attached: false }], NOW);
    expect(actions.some(a => a.type === 'reattach')).toBe(false);
    expect(actions.some(a => a.type === 'write-gap')).toBe(true);
    expect(actions.find(a => a.type === 'keep-off')).toBeTruthy();
  });

  it('drops tabs that no longer exist but still records the gap', () => {
    const actions = planRecovery([cdpTab({ tabId: 5 })], [{ tabId: 1, attached: false }], NOW);
    expect(actions.map(a => a.type)).toEqual(['write-gap', 'end-recording', 'drop']);
    expect(actions.find(a => a.type === 'end-recording')).toMatchObject({ reason: 'tab closed' });
  });

  it('restarts webRequest mode and writes a gap', () => {
    const saved = [{ tabId: 2, mode: 'webRequest' as const, recordingId: 'rw', since: 500, lastEventAt: 9000 }];
    const actions = planRecovery(saved, [{ tabId: 2, attached: false }], NOW);
    expect(actions).toContainEqual({ type: 'restart-webrequest', tabId: 2 });
    expect(actions).toContainEqual(expect.objectContaining({ type: 'write-gap',
      gap: expect.objectContaining({ source: 'webRequest', from: 9000, to: NOW }) }));
  });

  it('falls back to since when lastEventAt is unknown and keeps from <= to', () => {
    const actions = planRecovery([cdpTab({ lastEventAt: undefined })], [{ tabId: 1, attached: false }], NOW);
    expect(actions.find(a => a.type === 'write-gap')).toMatchObject({ gap: { from: 1000 } });
    const future = planRecovery([cdpTab({ lastEventAt: NOW + 5 })], [{ tabId: 1, attached: false }], NOW);
    expect(future.find(a => a.type === 'write-gap')).toMatchObject({ gap: { from: NOW, to: NOW } });
  });

  it('keeps popup status and ignores targets without tabId', () => {
    const actions = planRecovery([cdpTab({ popup: true })], [{ attached: true, extensionId: 'x' }, { tabId: 1, attached: false }], NOW);
    expect(actions).toContainEqual({ type: 'reattach', tabId: 1, alreadyAttached: false, popup: true });
  });

  it('drops closed off tabs and plans nothing for empty state', () => {
    expect(planRecovery([{ tabId: 9, mode: 'off' }], [], NOW)).toEqual([{ type: 'drop', tabId: 9, reason: 'tab closed' }]);
    expect(planRecovery([], [], NOW)).toEqual([]);
    expect(planRecovery([{ tabId: 1, mode: 'off' }], [{ tabId: 1, attached: false }], NOW)).toEqual([]);
  });
});

describe('buildGapRow', () => {
  it('builds a capture-gap exchange', () => {
    const row = buildGapRow({ recordingId: 'r', tabId: 4, source: 'cdp', from: 100, to: 200, reason: 'x' }, 300);
    expect(row).toMatchObject({
      id: 'gap:r:100', kind: 'capture-gap', recordingId: 'r', tabId: 4, startedAt: 100, endedAt: 200,
      gap: { reason: 'x', from: 100, to: 200 }, lastAccessedAt: 300, flags: [],
    });
  });

  it('allows an open gap', () => {
    const row = buildGapRow({ recordingId: 'r', tabId: 4, source: 'cdp', from: 100, reason: 'canceled' }, 300);
    expect(row.gap).toEqual({ reason: 'canceled', from: 100 });
    expect(row.endedAt).toBeUndefined();
  });
});

describe('parseSavedState', () => {
  it('keeps valid entries and drops junk', () => {
    expect(parseSavedState('nope')).toEqual([]);
    expect(parseSavedState([null, 5, { tabId: -1, mode: 'cdp' }, { tabId: 1, mode: 'weird' }, { tabId: 2, mode: 'cdp', recordingId: 'r', since: 1, lastEventAt: 2, popup: true }]))
      .toEqual([{ tabId: 2, mode: 'cdp', recordingId: 'r', since: 1, lastEventAt: 2, popup: true }]);
  });
});

describe('boot hooks', () => {
  it('runs hooks in order and survives a failing hook', async () => {
    const calls: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = onBootHooks.length;
    onBootHooks.push(() => { calls.push('a'); }, () => { throw new Error('boom'); }, async () => { calls.push('c'); });
    await runBootHooks({ now: 1 });
    expect(calls).toEqual(['a', 'c']);
    onBootHooks.length = before;
    error.mockRestore();
  });
});
