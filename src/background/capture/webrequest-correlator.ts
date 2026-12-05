/**
 * Turns chrome.webRequest events into metadata-only exchange rows. PURE: no chrome.*.
 * Every redirect hop is its own row. Bodies are never available (state 'unavailable-webrequest').
 */
import type { Header } from '../../core/http/types';
import { inScope } from '../../core/scope';
import { webRequestExchangeId } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import { addFlag, bodyInfo, hostOf, originOf, snapshot, type CapturedExchange, type CorrelatorAction } from './types';

export type WebRequestEventName =
  | 'before-request' | 'send-headers' | 'headers-received' | 'before-redirect' | 'completed' | 'error';

/** Subset of chrome.webRequest details used here (kept structural so tests need no chrome types). */
export interface WebRequestDetails {
  requestId: string;
  url: string;
  method: string;
  tabId: number;
  type?: string;
  timeStamp: number;
  ip?: string;
  fromCache?: boolean;
  frameId?: number;
  initiator?: string;
  statusCode?: number;
  statusLine?: string;
  requestHeaders?: Header[];
  responseHeaders?: Header[];
  error?: string;
  redirectUrl?: string;
  requestBody?: unknown;
}

export interface WebRequestCorrelatorOptions {
  settings: Settings;
  now: () => number;
  /** Recording of the webRequest capture currently active for the tab (called at request start). */
  getRecordingId: (tabId: number) => string | undefined;
}

interface Hop { ex: CapturedExchange; finished: boolean }
interface Chain {
  key: string;
  recordingId: string;
  tabId: number;
  requestId: string;
  hops: Hop[];
  /** Hop numbers below this were emitted by an earlier (dropped) incarnation of the chain. */
  hopBase: number;
  orphans: number;
  lastEventAt: number;
  done: boolean;
}
/** A dropped chain leaves a tombstone so a late event can never reuse (and overwrite) an id already emitted. */
interface Tombstone { nextHop: number; orphans: number; at: number }

const NO_BODY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const DONE_GRACE_MS = 10_000;
const MAX_CHAINS = 20000;
const TOMBSTONE_TTL_MS = 60 * 60_000;
const MAX_TOMBSTONES = 50_000;
const MAX_RELEASED = 10_000;

function parseStatusLine(line: string | undefined): { version?: string; text?: string } {
  const m = /^(HTTP\/\d(?:\.\d)?)\s+\d{3}\s*(.*)$/.exec(line ?? '');
  return m ? { version: m[1], text: m[2] } : {};
}

export class WebRequestCorrelator {
  private settings: Settings;
  private readonly chains = new Map<string, Chain>();
  private readonly tombstones = new Map<string, Tombstone>();
  private released: Array<{ tabId: number; requestId: string }> = [];
  private readonly opts: WebRequestCorrelatorOptions;

  constructor(opts: WebRequestCorrelatorOptions) {
    this.opts = opts;
    this.settings = opts.settings;
  }

  updateSettings(settings: Settings): void {
    this.settings = settings;
  }

  get openChains(): number {
    return this.chains.size;
  }

  /** Requests forgotten since the last call; lets the source release registry claims. */
  drainReleased(): Array<{ tabId: number; requestId: string }> {
    const out = this.released;
    this.released = [];
    return out;
  }

  handle(name: WebRequestEventName, d: WebRequestDetails): CorrelatorAction[] {
    if (!Number.isInteger(d.tabId) || d.tabId < 0) return [];
    const key = `${d.tabId}:${d.requestId}`;
    const at = Math.round(Number.isFinite(d.timeStamp) ? d.timeStamp : this.opts.now());
    let chain = this.chains.get(key);
    const actions: CorrelatorAction[] = [];

    if (name === 'before-request') {
      const recordingId = chain?.recordingId ?? this.opts.getRecordingId(d.tabId);
      if (recordingId === undefined) return [];
      if (!chain) chain = this.newChain(key, recordingId, d);
      const last = chain.hops.at(-1);
      if (last && !last.finished) {
        last.finished = true;
        addFlag(last.ex, 'incomplete');
        last.ex.endedAt = at;
        actions.push(this.upsert(last));
      }
      chain.done = false;
      chain.lastEventAt = this.opts.now();
      const hop = this.newHop(chain, d, at, true);
      actions.push(this.upsert(hop));
      return actions;
    }

    if (!chain) {
      // Event for a request we never saw start: separate, flagged row. Never merged with CDP rows.
      const recordingId = this.opts.getRecordingId(d.tabId);
      if (recordingId === undefined) return [];
      chain = this.newChain(key, recordingId, d);
      const orphan = this.newHop(chain, d, at, false, true);
      orphan.ex.flags.push('incomplete', 'ambiguous-collector');
    }
    chain.lastEventAt = this.opts.now();
    const hop = chain.hops.at(-1)!;
    const ex = hop.ex;

    switch (name) {
      case 'send-headers':
        if (d.requestHeaders) {
          ex.requestHeaders = d.requestHeaders.map(h => ({ name: h.name, value: h.value ?? '' }));
          ex.requestHeadersSource = 'webRequest';
        }
        break;
      case 'headers-received':
        this.applyResponse(ex, d);
        break;
      case 'before-redirect':
        this.applyResponse(ex, d);
        addFlag(ex, 'redirect');
        ex.endedAt = at;
        hop.finished = true;
        ex.responseBody = bodyInfo('unavailable-redirect');
        break;
      case 'completed':
        this.applyResponse(ex, d);
        ex.endedAt = at;
        hop.finished = true;
        chain.done = true;
        ex.responseBody = ex.method === 'HEAD' || ex.status === 204 || ex.status === 304
          ? bodyInfo('none') : bodyInfo('unavailable-webrequest');
        break;
      case 'error':
        ex.error = d.error ?? 'request failed';
        addFlag(ex, 'failed');
        ex.endedAt = at;
        hop.finished = true;
        chain.done = true;
        ex.responseBody = bodyInfo('none');
        break;
    }
    actions.push(this.upsert(hop));
    return actions;
  }

  /** Request keys (`${tabId}:${requestId}`) whose chain finished; lets the source release registry claims. */
  isDone(tabId: number, requestId: string): boolean {
    return this.chains.get(`${tabId}:${requestId}`)?.done ?? false;
  }

  sweepStale(olderThanMs: number): CorrelatorAction[] {
    this.pruneTombstones();
    return this.sweep(olderThanMs, false);
  }

  closeAll(): CorrelatorAction[] {
    return this.sweep(0, true);
  }

  closeTab(tabId: number): CorrelatorAction[] {
    const actions: CorrelatorAction[] = [];
    for (const [key, chain] of [...this.chains]) {
      if (chain.tabId !== tabId) continue;
      actions.push(...this.finalize(chain));
      this.forget(key, chain);
    }
    return actions;
  }

  private forget(key: string, chain: Chain): void {
    this.chains.delete(key);
    if (this.released.length < MAX_RELEASED) this.released.push({ tabId: chain.tabId, requestId: chain.requestId });
    const nextHop = chain.hopBase + chain.hops.length;
    if (nextHop > 0) {
      this.tombstones.delete(key);
      this.tombstones.set(key, { nextHop, orphans: chain.orphans, at: this.opts.now() });
      if (this.tombstones.size > MAX_TOMBSTONES) {
        const oldest = this.tombstones.keys().next().value;
        if (oldest !== undefined) this.tombstones.delete(oldest);
      }
    }
  }

  private pruneTombstones(): void {
    const cutoff = this.opts.now() - TOMBSTONE_TTL_MS;
    for (const [key, tomb] of this.tombstones) {
      if (tomb.at >= cutoff) break; // insertion order == age order
      this.tombstones.delete(key);
    }
  }

  private sweep(olderThanMs: number, force: boolean): CorrelatorAction[] {
    const actions: CorrelatorAction[] = [];
    const now = this.opts.now();
    for (const [key, chain] of [...this.chains]) {
      if (chain.done) {
        if (force || chain.lastEventAt <= now - Math.min(olderThanMs, DONE_GRACE_MS)) this.forget(key, chain);
        continue;
      }
      if (!force && chain.lastEventAt > now - olderThanMs) continue;
      actions.push(...this.finalize(chain));
      this.forget(key, chain);
    }
    return actions;
  }

  private finalize(chain: Chain): CorrelatorAction[] {
    const actions: CorrelatorAction[] = [];
    for (const hop of chain.hops) {
      if (hop.finished) continue;
      hop.finished = true;
      addFlag(hop.ex, 'incomplete');
      hop.ex.endedAt = this.opts.now();
      actions.push(this.upsert(hop));
    }
    return actions;
  }

  private newChain(key: string, recordingId: string, d: WebRequestDetails): Chain {
    const tomb = this.tombstones.get(key);
    this.tombstones.delete(key);
    const chain: Chain = { key, recordingId, tabId: d.tabId, requestId: d.requestId, hops: [],
      hopBase: tomb?.nextHop ?? 0, orphans: tomb?.orphans ?? 0, lastEventAt: this.opts.now(), done: false };
    this.chains.set(key, chain);
    if (this.chains.size > MAX_CHAINS) {
      for (const [k, c] of this.chains) {
        if (c.done) { this.forget(k, c); break; }
      }
    }
    return chain;
  }

  private newHop(chain: Chain, d: WebRequestDetails, startedAt: number, sawStart: boolean, orphan = false): Hop {
    const index = chain.hopBase + chain.hops.length;
    const base = webRequestExchangeId(chain.recordingId, chain.requestId);
    // An orphan of a chain that was dropped earlier must not reuse the plain ids of the rows already emitted.
    const id = orphan && chain.hopBase > 0 ? `${base}:orphan:${++chain.orphans}` : index === 0 ? base : `${base}:${index}`;
    const hasBody = d.requestBody !== undefined || !NO_BODY_METHODS.has(d.method.toUpperCase());
    const initiatorOrigin = originOf(d.initiator);
    const ex: CapturedExchange = {
      id,
      kind: 'exchange', recordingId: chain.recordingId, source: 'webRequest', tabId: d.tabId,
      requestId: chain.requestId, redirectHop: index, startedAt, method: d.method, url: d.url, host: hostOf(d.url),
      requestHeaders: [], requestHeadersSource: 'none',
      requestBody: sawStart && !hasBody ? bodyInfo('none') : bodyInfo('unavailable-webrequest'),
      responseBody: bodyInfo('none'), flags: [], inScope: inScope(d.url, this.settings.scope),
      lastAccessedAt: startedAt,
      ...(d.type ? { resourceType: d.type } : {}),
      context: {
        startedClock: Number.isFinite(d.timeStamp) ? 'browser' : 'observer',
        ...(Number.isSafeInteger(d.frameId) && d.frameId! >= 0 ? { frameId: d.frameId } : {}),
        ...(initiatorOrigin ? { initiatorOrigin } : {}),
      },
    };
    if (!sawStart) ex.requestBody = bodyInfo('unavailable-webrequest');
    const hop: Hop = { ex, finished: false };
    chain.hops.push(hop);
    return hop;
  }

  private applyResponse(ex: CapturedExchange, d: WebRequestDetails): void {
    if (typeof d.statusCode === 'number') ex.status = d.statusCode;
    const line = parseStatusLine(d.statusLine);
    if (line.text !== undefined) ex.statusText = line.text;
    if (line.version) ex.httpVersion = line.version;
    if (d.responseHeaders) {
      ex.responseHeaders = d.responseHeaders.map(h => ({ name: h.name, value: h.value ?? '' }));
      ex.responseHeadersSource = 'webRequest';
    }
    if (d.ip) ex.remoteAddress = d.ip;
    if (d.fromCache) {
      addFlag(ex, 'from-cache');
      ex.context = { ...ex.context, cache: 'browser' };
    }
  }

  private upsert(hop: Hop): CorrelatorAction {
    return { type: 'upsert', exchange: snapshot(hop.ex) };
  }
}
