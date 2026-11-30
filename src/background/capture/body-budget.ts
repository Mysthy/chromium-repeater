/** Extension-wide memory budget for body reads (bytes + concurrency), shared by all tabs. PURE (no chrome). */

export type Release = () => void;
export interface BodyBudgetLimits { maxBytes: number; maxConcurrent: number }
export interface AcquireOptions { timeoutMs: number; signal?: AbortSignal }

/** A base64 transfer holds the encoded string and the decoded bytes at the same time. */
export const BASE64_OVERHEAD = 1.4;

interface Waiter {
  cost: number;
  resolve: (release: Release | null) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

export class BodyBudget {
  private limits: BodyBudgetLimits;
  private usedBytes = 0;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(limits: BodyBudgetLimits) {
    this.limits = { ...limits };
  }

  static cost(bytes: number): number {
    return Math.max(1, Math.ceil((Number.isFinite(bytes) && bytes > 0 ? bytes : 0) * BASE64_OVERHEAD));
  }

  get stats() {
    return { usedBytes: this.usedBytes, active: this.active, waiting: this.queue.length, ...this.limits };
  }

  /** Limits can change at runtime (settings). Already granted reservations are not revoked. */
  update(limits: BodyBudgetLimits): void {
    this.limits = { ...limits };
    this.pump();
  }

  /** Resolves a release function, or null when the budget cannot be obtained (timeout, abort, never fits). */
  acquire(bytes: number, { timeoutMs, signal }: AcquireOptions): Promise<Release | null> {
    const cost = BodyBudget.cost(bytes);
    if (cost > this.limits.maxBytes || signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const waiter: Waiter = { cost, resolve };
      const abandon = () => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.settle(waiter, null);
        this.pump();
      };
      if (Number.isFinite(timeoutMs)) waiter.timer = setTimeout(abandon, Math.max(0, timeoutMs));
      if (signal) {
        signal.addEventListener('abort', abandon, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', abandon);
      }
      this.queue.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    // Strict FIFO: a large head request is never overtaken by smaller later ones.
    while (this.queue.length) {
      const head = this.queue[0];
      if (head.cost > this.limits.maxBytes) {
        // Limits shrank while waiting: it can never fit.
        this.queue.shift();
        this.settle(head, null);
        continue;
      }
      if (this.active >= this.limits.maxConcurrent || this.usedBytes + head.cost > this.limits.maxBytes) return;
      this.queue.shift();
      this.usedBytes += head.cost;
      this.active += 1;
      let released = false;
      this.settle(head, () => {
        if (released) return;
        released = true;
        this.usedBytes -= head.cost;
        this.active -= 1;
        this.pump();
      });
    }
  }

  private settle(waiter: Waiter, value: Release | null): void {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    waiter.cleanup?.();
    waiter.resolve(value);
  }
}

let shared: BodyBudget | undefined;
/** The one budget for the whole extension. Later calls only update the limits. */
export function sharedBodyBudget(limits: BodyBudgetLimits): BodyBudget {
  if (shared) shared.update(limits);
  else shared = new BodyBudget(limits);
  return shared;
}
export function resetSharedBodyBudgetForTests(): void {
  shared = undefined;
}
