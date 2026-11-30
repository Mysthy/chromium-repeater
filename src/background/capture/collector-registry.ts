/**
 * Per-tab collector timeline. PURE (no chrome).
 *
 * Rule: a request belongs to the collector that was active for its tab when the request STARTED.
 * Events of a collector for a request it does not own are dropped, with one exception: while a collector
 * is active, an event for a request it never saw start is an "orphan" (the request began before attach
 * or under the other collector). Orphans become separate rows flagged 'ambiguous-collector' and are
 * NEVER merged with rows of the other collector by URL or time.
 */
import type { CaptureSource } from '../../shared/model';

export type Mode = CaptureSource | 'off';
export type Admission = 'owned' | 'orphan' | 'drop';

interface Interval { mode: Mode; from: number }

const MAX_INTERVALS_PER_TAB = 64;
const MAX_CLAIMS = 100_000;

export class CollectorRegistry {
  private readonly timelines = new Map<number, Interval[]>();
  private readonly claims = new Set<string>();

  /** Record a mode switch effective from `at`. Same-mode calls are no-ops. */
  setMode(tabId: number, mode: Mode, at: number): void {
    const timeline = this.timelines.get(tabId) ?? [];
    if (timeline.at(-1)?.mode === mode) return;
    // Keep timeline ordered even if a late call arrives with an older timestamp.
    const from = Math.max(at, timeline.at(-1)?.from ?? at);
    timeline.push({ mode, from });
    if (timeline.length > MAX_INTERVALS_PER_TAB) timeline.splice(0, timeline.length - MAX_INTERVALS_PER_TAB);
    this.timelines.set(tabId, timeline);
  }

  currentMode(tabId: number): Mode {
    return this.timelines.get(tabId)?.at(-1)?.mode ?? 'off';
  }

  /** Mode that was active at instant `at`. Before the first recorded switch: 'off'. */
  modeAt(tabId: number, at: number): Mode {
    const timeline = this.timelines.get(tabId);
    if (!timeline) return 'off';
    for (let i = timeline.length - 1; i >= 0; i--) if (timeline[i].from <= at) return timeline[i].mode;
    return 'off';
  }

  private key(source: CaptureSource, tabId: number, requestKey: string): string {
    return `${source}|${tabId}|${requestKey}`;
  }

  /** Called at request start. Returns true (and records ownership) only if `source` was active at `at`. */
  claim(source: CaptureSource, tabId: number, requestKey: string, at: number): boolean {
    if (this.modeAt(tabId, at) !== source) return false;
    this.claims.add(this.key(source, tabId, requestKey));
    if (this.claims.size > MAX_CLAIMS) {
      const oldest = this.claims.values().next().value;
      if (oldest !== undefined) this.claims.delete(oldest);
    }
    return true;
  }

  owns(source: CaptureSource, tabId: number, requestKey: string): boolean {
    return this.claims.has(this.key(source, tabId, requestKey));
  }

  /**
   * Decide what to do with a non-start event.
   * 'owned'  - the request was claimed by `source`; process regardless of the current mode.
   * 'orphan' - not claimed, but `source` is the active collector now; make a flagged, separate row.
   * 'drop'   - the other collector (or nobody) is active and the request is not ours.
   */
  admit(source: CaptureSource, tabId: number, requestKey: string, at: number): Admission {
    if (this.owns(source, tabId, requestKey)) return 'owned';
    return this.modeAt(tabId, at) === source ? 'orphan' : 'drop';
  }

  release(source: CaptureSource, tabId: number, requestKey: string): void {
    this.claims.delete(this.key(source, tabId, requestKey));
  }

  /** Drop the ownership claims `source` holds for a tab (session ended, requests swept). Timeline untouched. */
  releaseTab(source: CaptureSource, tabId: number): void {
    const prefix = `${source}|${tabId}|`;
    for (const key of [...this.claims]) if (key.startsWith(prefix)) this.claims.delete(key);
  }

  /** Forget everything about a tab (tab closed). */
  forgetTab(tabId: number): void {
    this.timelines.delete(tabId);
    const prefix = `|${tabId}|`;
    for (const key of [...this.claims]) {
      const first = key.indexOf('|');
      if (key.slice(first, first + prefix.length) === prefix) this.claims.delete(key);
    }
  }

  /** Does the registry still hold a timeline for the tab? (tests, leak checks) */
  knows(tabId: number): boolean {
    return this.timelines.has(tabId);
  }

  get claimCount(): number {
    return this.claims.size;
  }
}
