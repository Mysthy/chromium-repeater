import type { RepeaterRun, RepeaterRunStatus } from '../../shared/model';

export interface RunsSyncOptions {
  listRuns: (tabId: string) => Promise<RepeaterRun[]>;
  getRun: (id: string) => Promise<RepeaterRun | undefined>;
  onRuns: (tabId: string | null, runs: RepeaterRun[]) => void;
  onLoading: (loading: boolean) => void;
  onError: (error: string | null) => void;
  /** Port messages that arrive within this window are read together. */
  coalesceMs?: number;
  /** While a run is pending, it is re-read this often in case a port message was lost. */
  pollMs?: number;
}

/** Newest first; equal timestamps order by id so the list never jumps. */
export function sortRuns(runs: Iterable<RepeaterRun>): RepeaterRun[] {
  return [...runs].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
}

const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

/**
 * Keeps the runs of one Repeater tab in step with IndexedDB without re-reading the whole list on every event.
 * The whole list is read when the tab is entered and after a port reconnect; a `repeater-run` message re-reads
 * only the run it names (coalescing bursts), and messages for other tabs are ignored. Results of reads that were
 * superseded (another tab was entered, or a newer read of the same run started) are dropped.
 */
export class RunsSync {
  private tabId: string | null = null;
  private runs = new Map<string, RepeaterRun>();
  private epoch = 0;
  private tick = 0;
  private listing = false;
  private readonly requestSeq = new Map<string, number>();
  private readonly appliedAt = new Map<string, number>();
  private queue = new Set<string>();
  private readonly notifiedStatus = new Map<string, RepeaterRunStatus>();
  private readonly syntheticRuns = new Set<string>();
  private queueTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  constructor(private readonly opts: RunsSyncOptions) {}

  setTab(tabId: string | null): void {
    if (this.disposed) return;
    this.epoch++;
    this.tabId = tabId;
    this.runs = new Map();
    this.requestSeq.clear();
    this.appliedAt.clear();
    this.queue.clear();
    this.syntheticRuns.clear();
    this.listing = false;
    this.clearTimers();
    this.opts.onRuns(tabId, []);
    void this.loadAll(true);
  }

  /** A `repeater-run` message from the service worker. */
  notify(message: { runId: string; tabId: string; status?: RepeaterRunStatus }): void {
    if (this.disposed) return;
    // Keep terminal notices across tab switches (and when received on another tab) until IndexedDB catches up.
    if (message.status && message.status !== 'pending') {
      this.notifiedStatus.set(message.runId, message.status);
    }
    if (message.tabId !== this.tabId) return;
    this.queue.add(message.runId);
    if (this.queueTimer !== undefined) return;
    this.queueTimer = setTimeout(() => {
      this.queueTimer = undefined;
      const ids = [...this.queue];
      this.queue.clear();
      for (const id of ids) void this.refresh(id);
    }, this.opts.coalesceMs ?? 75);
  }

  /** The port reconnected: events may have been missed, read everything once (unless that is already happening). */
  reconnected(): void {
    if (this.disposed || this.listing) return;
    void this.loadAll(false);
  }

  /** Re-reads one run and puts it into the list (used after a send acknowledgment too). */
  async refresh(id: string): Promise<void> {
    if (this.disposed || this.tabId === null) return;
    const epoch = this.epoch;
    const seq = (this.requestSeq.get(id) ?? 0) + 1;
    this.requestSeq.set(id, seq);
    try {
      const run = await this.opts.getRun(id);
      if (epoch !== this.epoch || this.requestSeq.get(id) !== seq) return;
      if (!run || run.tabId !== this.tabId) return;
      const current = this.runs.get(id);
      const currentDurableTerminal = current !== undefined && current.status !== 'pending' && !this.syntheticRuns.has(id);
      if (run.status === 'pending' && currentDurableTerminal) {
        this.notifiedStatus.delete(id);
        this.opts.onError(null);
        return;
      }
      this.runs.set(id, this.resolveRunStatus(run));
      this.appliedAt.set(id, ++this.tick);
      this.opts.onError(null);
      this.publish();
    } catch (err) {
      if (epoch === this.epoch && this.requestSeq.get(id) === seq) {
        const existing = this.runs.get(id);
        if (existing && existing.status === 'pending' && this.notifiedStatus.has(id)) {
          this.runs.set(id, this.resolveRunStatus(existing));
          this.appliedAt.set(id, ++this.tick);
          this.publish();
        }
        this.opts.onError(errorText(err, 'Could not read the run.'));
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.epoch++;
    this.notifiedStatus.clear();
    this.syntheticRuns.clear();
    this.clearTimers();
  }

  private async loadAll(showLoading: boolean): Promise<void> {
    const { tabId, epoch } = this;
    if (tabId === null) {
      this.opts.onLoading(false);
      this.opts.onError(null);
      return;
    }
    const started = ++this.tick;
    this.listing = true;
    if (showLoading) this.opts.onLoading(true);
    try {
      const list = await this.opts.listRuns(tabId);
      if (epoch !== this.epoch) return;
      const next = new Map<string, RepeaterRun>();
      for (const run of list) {
        const durableTerminal = run.status !== 'pending';
        const newer = (this.appliedAt.get(run.id) ?? 0) > started ? this.runs.get(run.id) : undefined;
        const newerDurableTerminal = newer !== undefined && newer.status !== 'pending' && !this.syntheticRuns.has(run.id);
        // A durable terminal row always beats a pending or synthetic fallback row.
        if (newer !== undefined && (!durableTerminal || newerDurableTerminal)) {
          if (newerDurableTerminal) this.notifiedStatus.delete(run.id);
          next.set(run.id, newer);
        } else {
          next.set(run.id, this.resolveRunStatus(run));
        }
      }
      // A run read individually after this list was requested may not be in the list yet.
      for (const [id, run] of this.runs) {
        if (!next.has(id) && (this.appliedAt.get(id) ?? 0) > started) next.set(id, run);
      }
      this.runs = next;
      this.opts.onError(null);
      this.publish();
    } catch (err) {
      if (epoch === this.epoch) this.opts.onError(errorText(err, 'Could not read the run history.'));
    } finally {
      if (epoch === this.epoch) {
        this.listing = false;
        this.opts.onLoading(false);
      }
    }
  }

  private publish(): void {
    const sorted = sortRuns(this.runs.values());
    this.opts.onRuns(this.tabId, sorted);
    const hasPending = sorted.some(run => run.status === 'pending');
    if (hasPending && this.pollTimer === undefined) {
      this.pollTimer = setInterval(() => {
        for (const run of this.runs.values()) if (run.status === 'pending') void this.refresh(run.id);
      }, this.opts.pollMs ?? 2000);
    } else if (!hasPending && this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private resolveRunStatus(run: RepeaterRun): RepeaterRun {
    if (run.status !== 'pending') {
      this.notifiedStatus.delete(run.id);
      this.syntheticRuns.delete(run.id);
      return run;
    }
    const notified = this.notifiedStatus.get(run.id);
    if (!notified) return run;
    this.syntheticRuns.add(run.id);
    return {
      ...run,
      status: notified,
      error: run.error
        || 'The service worker reported this run ' + notified + ', but the result could not be saved to IndexedDB. '
        + 'If the request was already sent, it may have reached the server.',
    };
  }

  private clearTimers(): void {
    if (this.queueTimer !== undefined) clearTimeout(this.queueTimer);
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer);
    this.queueTimer = undefined;
    this.pollTimer = undefined;
  }
}
