import type { RepeaterTab } from '../../shared/model';

export interface SaveStatus {
  state: 'saved' | 'saving' | 'error';
  error?: string;
}

export interface TabSaverOptions {
  write: (tab: RepeaterTab) => Promise<unknown>;
  /** The current in-memory version of a tab. */
  read: (id: string) => RepeaterTab | undefined;
  onStatus: (status: SaveStatus) => void;
  delayMs?: number;
}

const errorText = (err: unknown) => (err instanceof Error && err.message ? err.message : 'Could not save the tab.');

/**
 * Debounced, serialized writer for Repeater tabs. A tab stays a "draft" (dirty) until a write of its latest version
 * commits: a failed write keeps the draft and the error, an edit made while a write is running keeps it dirty, and a
 * tab that is being closed can never be written again, so a late edit cannot recreate it.
 */
export class TabSaver {
  private readonly dirty = new Map<string, number>();
  private readonly failed = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly closing = new Set<string>();
  private version = 0;
  private running = 0;

  constructor(private readonly opts: TabSaverOptions) {}

  /** Marks the tab dirty and writes it after the debounce delay. */
  schedule(id: string): void {
    if (this.closing.has(id)) return;
    this.dirty.set(id, ++this.version);
    const existing = this.timers.get(id);
    if (existing !== undefined) clearTimeout(existing);
    this.timers.set(id, setTimeout(() => void this.write(id), this.opts.delayMs ?? 500));
    this.emit();
  }

  /** Writes the given tabs (default: every dirty tab) now. Resolves true when none of them is left unsaved. */
  async flush(ids?: readonly string[]): Promise<boolean> {
    const targets = ids ?? [...this.dirty.keys()];
    const results = await Promise.all(targets.map(id => this.write(id)));
    return results.every(Boolean);
  }

  /** Ids with an unsaved draft: waiting for the debounce, being written, or whose last write failed. */
  dirtyIds(): ReadonlySet<string> {
    return new Set(this.dirty.keys());
  }

  closingIds(): ReadonlySet<string> {
    return this.closing;
  }

  isClosing(id: string): boolean {
    return this.closing.has(id);
  }

  errorFor(id: string): string | undefined {
    return this.failed.get(id);
  }

  /**
   * Called before the tab is deleted: drops its draft and forbids further writes. Resolves once a write that is
   * already running has finished, so the delete is guaranteed to come last.
   */
  async markClosing(id: string): Promise<void> {
    this.closing.add(id);
    this.forget(id);
    this.emit();
    await (this.chains.get(id) ?? Promise.resolve());
  }

  /** The delete failed: the tab exists again and can be saved. */
  reopen(id: string): void {
    this.closing.delete(id);
  }

  /** Drops the draft of a tab that was rolled back (never stored). */
  discard(id: string): void {
    this.forget(id);
    this.emit();
  }

  private forget(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(id);
    this.dirty.delete(id);
    this.failed.delete(id);
  }

  private write(id: string): Promise<boolean> {
    const timer = this.timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(id);
    if (this.closing.has(id) || !this.dirty.has(id)) return Promise.resolve(!this.failed.has(id));
    this.running++;
    const previous = this.chains.get(id) ?? Promise.resolve();
    const run = previous.then(async (): Promise<boolean> => {
      if (this.closing.has(id)) return true;
      const version = this.dirty.get(id);
      if (version === undefined) return !this.failed.has(id); // an earlier queued write already covered it
      const tab = this.opts.read(id);
      if (!tab) {
        this.forget(id);
        return true;
      }
      try {
        await this.opts.write(tab);
      } catch (err) {
        this.failed.set(id, errorText(err));
        return false;
      }
      this.failed.delete(id);
      // Only a write of the latest version retires the draft; an edit made meanwhile keeps it dirty.
      if (this.dirty.get(id) === version) this.dirty.delete(id);
      return true;
    });
    const settled = run.finally(() => {
      this.running--;
      if (this.chains.get(id) === settled) this.chains.delete(id);
      this.emit();
    });
    this.chains.set(id, settled);
    return settled.catch(() => false);
  }

  private emit(): void {
    if (this.failed.size > 0) {
      this.opts.onStatus({ state: 'error', error: this.failed.values().next().value });
    } else if (this.dirty.size > 0 || this.running > 0) {
      this.opts.onStatus({ state: 'saving' });
    } else {
      this.opts.onStatus({ state: 'saved' });
    }
  }
}
