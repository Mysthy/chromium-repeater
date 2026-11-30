import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BodyBudget, resetSharedBodyBudgetForTests, sharedBodyBudget } from './body-budget';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); resetSharedBodyBudgetForTests(); });

const settled = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('BodyBudget', () => {
  it('accounts ~1.4x for base64 transfer', () => {
    expect(BodyBudget.cost(1000)).toBe(1400);
    expect(BodyBudget.cost(0)).toBe(1);
  });

  it('grants within limits and reports usage', async () => {
    const budget = new BodyBudget({ maxBytes: 10_000, maxConcurrent: 2 });
    const release = await budget.acquire(1000, { timeoutMs: 100 });
    expect(release).toBeTypeOf('function');
    expect(budget.stats).toMatchObject({ usedBytes: 1400, active: 1, waiting: 0 });
    release!();
    expect(budget.stats).toMatchObject({ usedBytes: 0, active: 0 });
  });

  it('release is idempotent', async () => {
    const budget = new BodyBudget({ maxBytes: 10_000, maxConcurrent: 2 });
    const release = (await budget.acquire(1000, { timeoutMs: 100 }))!;
    release();
    release();
    expect(budget.stats.usedBytes).toBe(0);
    expect(budget.stats.active).toBe(0);
  });

  it('never exceeds maxConcurrent and serves waiters FIFO', async () => {
    const budget = new BodyBudget({ maxBytes: 1_000_000, maxConcurrent: 2 });
    const order: number[] = [];
    const releases: Array<() => void> = [];
    const take = (n: number) => budget.acquire(10, { timeoutMs: 10_000 }).then(r => { order.push(n); releases.push(r!); });
    void take(1); void take(2); void take(3); void take(4);
    await settled();
    expect(order).toEqual([1, 2]);
    expect(budget.stats).toMatchObject({ active: 2, waiting: 2 });
    releases[0]();
    await settled();
    expect(order).toEqual([1, 2, 3]);
    expect(budget.stats.active).toBe(2);
    releases[1]();
    await settled();
    expect(order).toEqual([1, 2, 3, 4]);
  });

  it('never exceeds maxBytes; a large head is not overtaken by smaller later requests', async () => {
    const budget = new BodyBudget({ maxBytes: 1000, maxConcurrent: 8 });
    const order: string[] = [];
    const first = (await budget.acquire(400, { timeoutMs: 1000 }))!; // cost 560
    const big = budget.acquire(400, { timeoutMs: 10_000 }).then(r => { order.push('big'); return r; }); // 560: waits
    const small = budget.acquire(10, { timeoutMs: 10_000 }).then(r => { order.push('small'); return r; }); // would fit, must wait
    await settled();
    expect(order).toEqual([]);
    expect(budget.stats.usedBytes).toBeLessThanOrEqual(1000);
    first();
    await settled();
    expect(order).toEqual(['big', 'small']);
    expect(budget.stats.usedBytes).toBeLessThanOrEqual(1000);
    (await big)!(); (await small)!();
    expect(budget.stats.usedBytes).toBe(0);
  });

  it('returns null immediately when a request can never fit', async () => {
    const budget = new BodyBudget({ maxBytes: 1000, maxConcurrent: 2 });
    expect(await budget.acquire(10_000, { timeoutMs: 1000 })).toBeNull();
    expect(budget.stats.waiting).toBe(0);
  });

  it('times out waiting and frees the queue position', async () => {
    const budget = new BodyBudget({ maxBytes: 1000, maxConcurrent: 1 });
    const held = (await budget.acquire(10, { timeoutMs: 1000 }))!;
    const waiting = budget.acquire(10, { timeoutMs: 500 });
    const behind = budget.acquire(10, { timeoutMs: 10_000 });
    vi.advanceTimersByTime(501);
    expect(await waiting).toBeNull();
    expect(budget.stats.waiting).toBe(1);
    held();
    const got = await behind;
    expect(got).toBeTypeOf('function');
    got!();
  });

  it('abort signal cancels a waiter', async () => {
    const budget = new BodyBudget({ maxBytes: 1000, maxConcurrent: 1 });
    const held = (await budget.acquire(10, { timeoutMs: 1000 }))!;
    const controller = new AbortController();
    const waiting = budget.acquire(10, { timeoutMs: 10_000, signal: controller.signal });
    controller.abort();
    expect(await waiting).toBeNull();
    expect(await budget.acquire(10, { timeoutMs: 1000, signal: controller.signal })).toBeNull();
    held();
    expect(budget.stats).toMatchObject({ usedBytes: 0, waiting: 0 });
  });

  it('one shared instance serves all callers; later calls only update limits', async () => {
    const a = sharedBodyBudget({ maxBytes: 1000, maxConcurrent: 1 });
    const b = sharedBodyBudget({ maxBytes: 5000, maxConcurrent: 3 });
    expect(a).toBe(b);
    expect(b.stats).toMatchObject({ maxBytes: 5000, maxConcurrent: 3 });
    const r1 = (await a.acquire(10, { timeoutMs: 100 }))!;
    const r2 = (await b.acquire(10, { timeoutMs: 100 }))!;
    expect(a.stats.active).toBe(2);
    r1(); r2();
  });
});
