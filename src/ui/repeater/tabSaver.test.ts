import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepeaterTab } from '../../shared/model';
import { TabSaver, type SaveStatus } from './tabSaver';

const tab = (id: string, raw: string): RepeaterTab => ({
  id, title: id, order: 0, raw, target: { scheme: 'https', host: 'a.test' }, createdAt: 1, updatedAt: 1,
});

function setup(opts: { write?: (tab: RepeaterTab) => Promise<unknown> } = {}) {
  const tabs = new Map<string, RepeaterTab>();
  const written: string[] = [];
  const statuses: SaveStatus[] = [];
  const write = vi.fn(opts.write ?? (async (t: RepeaterTab) => { written.push(`${t.id}:${t.raw}`); }));
  const saver = new TabSaver({ write, read: id => tabs.get(id), onStatus: s => statuses.push(s), delayMs: 500 });
  const edit = (id: string, raw: string) => {
    tabs.set(id, tab(id, raw));
    saver.schedule(id);
  };
  return { saver, write, written, statuses, tabs, edit };
}

const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe('TabSaver', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces edits into one write of the latest version', async () => {
    const { saver, written, statuses, edit } = setup();
    edit('a', 'one');
    edit('a', 'two');
    expect(saver.dirtyIds().has('a')).toBe(true);
    expect(statuses.at(-1)).toEqual({ state: 'saving' });
    await vi.advanceTimersByTimeAsync(499);
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(['a:two']);
    expect(saver.dirtyIds().size).toBe(0);
    expect(statuses.at(-1)).toEqual({ state: 'saved' });
  });

  it('flush writes now and resolves true', async () => {
    const { saver, written, edit } = setup();
    edit('a', 'one');
    await expect(saver.flush(['a'])).resolves.toBe(true);
    expect(written).toEqual(['a:one']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(written).toEqual(['a:one']); // the debounce timer was cancelled
    await expect(saver.flush(['a'])).resolves.toBe(true); // nothing dirty
  });

  it('keeps the draft and reports the error when a write fails, then recovers on retry', async () => {
    let fail = true;
    const { saver, statuses, written, edit } = setup({
      write: async t => {
        if (fail) throw new Error('quota exceeded');
        written.push(`${t.id}:${t.raw}`);
      },
    });
    edit('a', 'draft');
    await expect(saver.flush(['a'])).resolves.toBe(false);
    expect(saver.dirtyIds().has('a')).toBe(true);
    expect(saver.errorFor('a')).toBe('quota exceeded');
    expect(statuses.at(-1)).toEqual({ state: 'error', error: 'quota exceeded' });
    fail = false;
    await expect(saver.flush()).resolves.toBe(true);
    expect(written).toEqual(['a:draft']);
    expect(saver.dirtyIds().size).toBe(0);
    expect(statuses.at(-1)).toEqual({ state: 'saved' });
  });

  it('does not retire a draft edited while its write was running', async () => {
    const gate = deferred();
    const writes: string[] = [];
    const { saver, edit } = setup({
      write: async t => {
        writes.push(t.raw);
        if (writes.length === 1) await gate.promise;
      },
    });
    edit('a', 'first');
    const flushing = saver.flush(['a']);
    await vi.advanceTimersByTimeAsync(0);
    edit('a', 'second'); // typed while the first write is in flight
    gate.resolve();
    await flushing;
    expect(saver.dirtyIds().has('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(writes).toEqual(['first', 'second']);
    expect(saver.dirtyIds().size).toBe(0);
  });

  it('writes one tab at a time, in order', async () => {
    const gate = deferred();
    const order: string[] = [];
    const { saver, edit } = setup({
      write: async t => {
        order.push(`start ${t.raw}`);
        if (t.raw === 'one') await gate.promise;
        order.push(`end ${t.raw}`);
      },
    });
    edit('a', 'one');
    const first = saver.flush(['a']);
    await vi.advanceTimersByTimeAsync(0);
    edit('a', 'two');
    const second = saver.flush(['a']);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['start one']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['start one', 'end one', 'start two', 'end two']);
  });

  it('a tab marked closing is never written again, even by a late edit', async () => {
    const gate = deferred();
    const { saver, write, edit } = setup({ write: async () => { await gate.promise; } });
    edit('a', 'one');
    const flushing = saver.flush(['a']);
    await vi.advanceTimersByTimeAsync(0);
    let closed = false;
    const closing = saver.markClosing('a').then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(false); // waits for the running write, so a delete issued next comes last
    edit('a', 'late edit');
    gate.resolve();
    await Promise.all([flushing, closing]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(saver.isClosing('a')).toBe(true);
    expect(saver.dirtyIds().has('a')).toBe(false);
    expect(saver.closingIds().has('a')).toBe(true);
    saver.reopen('a');
    edit('a', 'back');
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('discard drops a draft and its error', async () => {
    const { saver, statuses, edit } = setup({ write: async () => { throw new Error('nope'); } });
    edit('a', 'x');
    await saver.flush(['a']);
    expect(statuses.at(-1)?.state).toBe('error');
    saver.discard('a');
    expect(saver.dirtyIds().size).toBe(0);
    expect(statuses.at(-1)).toEqual({ state: 'saved' });
  });

  it('forgets a tab that no longer exists in memory', async () => {
    const { saver, write, tabs, edit } = setup();
    edit('a', 'x');
    tabs.delete('a');
    await expect(saver.flush(['a'])).resolves.toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(saver.dirtyIds().size).toBe(0);
  });
});
