/**
 * Turns raw CDP Network events of ONE tab (all of its sessions) into exchange rows and body-read actions.
 * PURE: no chrome.*, deterministic given `now`. See docs/specs/m2-spec.md.
 */
import { base64Decode, utf8Encode } from '../../core/bytes';
import { getHeader } from '../../core/http/headers';
import type { Header } from '../../core/http/types';
import { inScope } from '../../core/scope';
import { exchangeId, type BodyState, type ExchangeFlag } from '../../shared/model';
import { mimeAllowed, type Settings } from '../../shared/settings';
import {
  addFlag, bodyInfo, hostOf, originOf, snapshot,
  type BodyPart, type BodyReadResult, type CapturedExchange, type CorrelatorAction,
} from './types';

export interface CdpCorrelatorOptions {
  recordingId: string;
  tabId: number;
  settings: Settings;
  now: () => number;
  /** Flags added to every row of this recording (e.g. 'popup'). */
  baseFlags?: ExchangeFlag[];
}
export interface CdpEvent { sessionId?: string; method: string; params: any }

const MAIN_SESSION = 'main';
const MAX_EXTRAS_PER_CHAIN = 16;
const MAX_STUB_CHAINS = 2000;
const MAX_CHAINS = 20000;
const DONE_CHAIN_GRACE_MS = 10_000;
/** A dropped chain leaves a tombstone so a late event can never reuse (and overwrite) an id that was already emitted. */
const TOMBSTONE_TTL_MS = 60 * 60_000;
const MAX_TOMBSTONES = 50_000;
const MAX_RELEASED = 10_000;

interface Rec {
  ex: CapturedExchange;
  sessionId?: string;
  requestId: string;
  hop: number;
  decoded: number;
  encoded: number;
  wire?: number;
  /** Content-Length of the base response (extra headers may replace the visible header list). */
  contentLength?: number;
  finished: boolean;
  /** True when the request start was seen (false for orphans). */
  sawStart: boolean;
  sawResponse: boolean;
  pending: Set<BodyPart>;
  /** Built from a redirectResponse of a hop whose start we never saw. Never receives ExtraInfo. */
  synthetic: boolean;
  /** Does this hop get a ExtraInfo pair? From redirectHasExtraInfo / hasExtraInfo; undefined until the response is known. */
  expectsExtra?: boolean;
  reqExtra?: any;
  respExtra?: any;
  baseRequestHeaders?: { headers: Header[]; source: CapturedExchange['requestHeadersSource'] };
  /** We refused to apply a buffered ExtraInfo (status mismatch) and flagged the row. */
  declined: boolean;
  /** Why this row is an orphan (shown in the body state). */
  orphanReason?: string;
}
interface Chain {
  key: string;
  sessionId?: string;
  requestId: string;
  recs: Map<number, Rec>;
  current: number;
  /** Next hop number to hand out. Continues after a tombstone so ids never repeat. */
  nextHop: number;
  /** > 0: rows with hop numbers below this were emitted by an earlier (dropped) incarnation of the chain. */
  hopBase: number;
  orphans: number;
  /** Unconsumed ExtraInfo events, oldest first. Paired with hops that expect one. */
  reqExtras: any[];
  respExtras: any[];
  lastEventAt: number;
  done: boolean;
}
interface Tombstone { nextHop: number; orphans: number; at: number }

const statusCompatible = (status: number | undefined, wire: unknown): boolean =>
  status === undefined || typeof wire !== 'number' || status === wire || (wire === 304 && status === 200);

const PROTOCOLS: Record<string, string> = { 'http/1.0': 'HTTP/1.0', 'http/1.1': 'HTTP/1.1', h2: 'HTTP/2', h3: 'HTTP/3', spdy: 'SPDY' };

function headersFromObject(obj: Record<string, unknown> | undefined): Header[] {
  const out: Header[] = [];
  for (const [name, value] of Object.entries(obj ?? {})) {
    for (const part of String(value).split('\n')) out.push({ name, value: part });
  }
  return out;
}

/** Parse "Status/Request line\r\nName: value\r\n..." keeping order, duplicates and case. */
export function parseHeadersText(text: string): Header[] {
  const out: Header[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') break;
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1].value += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':', line.startsWith(':') ? 1 : 0);
    if (colon <= 0) continue;
    out.push({ name: line.slice(0, colon), value: line.slice(colon + 1).replace(/^[ \t]+/, '').replace(/[ \t]+$/, '') });
  }
  return out;
}

function headersFromExtra(extra: any): Header[] {
  if (typeof extra?.headersText === 'string' && extra.headersText) {
    const parsed = parseHeadersText(extra.headersText);
    if (parsed.length) return parsed;
  }
  return headersFromObject(extra?.headers);
}

function bytesFromEntries(entries: any[]): Uint8Array | undefined {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    if (typeof entry?.bytes !== 'string') return undefined;
    try { parts.push(base64Decode(entry.bytes)); } catch { return undefined; }
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

export class CdpCorrelator {
  private settings: Settings;
  private readonly chains = new Map<string, Chain>();
  private readonly byId = new Map<string, Rec>();
  private readonly tombstones = new Map<string, Tombstone>();
  private released: string[] = [];
  private readonly opts: CdpCorrelatorOptions;

  constructor(opts: CdpCorrelatorOptions) {
    this.opts = opts;
    this.settings = opts.settings;
  }

  updateSettings(settings: Settings): void {
    this.settings = settings;
  }

  get openChains(): number {
    return this.chains.size;
  }

  /** Chain keys (`session:requestId`) forgotten since the last call; lets the source release registry claims. */
  drainReleased(): string[] {
    const out = this.released;
    this.released = [];
    return out;
  }

  handle(ev: CdpEvent): CorrelatorAction[] {
    const p = ev.params ?? {};
    switch (ev.method) {
      case 'Network.requestWillBeSent': return this.onRequestWillBeSent(ev.sessionId, p);
      case 'Network.requestWillBeSentExtraInfo': return this.onRequestExtra(ev.sessionId, p);
      case 'Network.responseReceived': return this.onResponseReceived(ev.sessionId, p);
      case 'Network.responseReceivedExtraInfo': return this.onResponseExtra(ev.sessionId, p);
      case 'Network.requestServedFromCache': return this.onServedFromCache(ev.sessionId, p);
      case 'Network.dataReceived': return this.onDataReceived(ev.sessionId, p);
      case 'Network.loadingFinished': return this.onLoadingFinished(ev.sessionId, p);
      case 'Network.loadingFailed': return this.onLoadingFailed(ev.sessionId, p);
      default: return [];
    }
  }

  /** Result of an executed read-*-body action. */
  onBodyRead(exchangeIdValue: string, part: BodyPart, result: BodyReadResult): CorrelatorAction[] {
    const rec = this.byId.get(exchangeIdValue);
    if (!rec) return [];
    const mimeType = part === 'response' ? rec.ex.mimeType : getHeader(rec.ex.requestHeaders, 'content-type');
    const info = result.ok
      ? { state: 'captured' as BodyState, size: result.size, bodyId: result.bodyId, ...(mimeType ? { mimeType } : {}) }
      : bodyInfo(result.state, result.reason);
    if (part === 'response') rec.ex.responseBody = info; else rec.ex.requestBody = info;
    rec.pending.delete(part);
    return [this.upsert(rec)];
  }

  /** Marks rows without any recent event as incomplete and forgets them. Skips chains with body reads in flight. */
  sweepStale(olderThanMs: number): CorrelatorAction[] {
    this.pruneTombstones();
    return this.sweep(olderThanMs, false);
  }

  /** Detach / stop: every unfinished row becomes 'incomplete'. */
  closeAll(): CorrelatorAction[] {
    return this.sweep(0, true);
  }

  /** A child target went away (Target.detachedFromTarget): finalize its chains now. */
  closeSession(sessionId: string): CorrelatorAction[] {
    return this.sweep(0, true, chain => chain.sessionId === sessionId);
  }

  // ---- event handlers ---------------------------------------------------

  private onRequestWillBeSent(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const requestId: string = p.requestId;
    const actions: CorrelatorAction[] = [];
    const touched = new Set<Rec>();
    let chain = this.chains.get(this.chainKey(sessionId, requestId));
    const startedAt = Number.isFinite(p.wallTime) ? Math.round(p.wallTime * 1000) : this.opts.now();

    if (p.redirectResponse) {
      if (!chain || chain.current < 0) {
        chain = chain ?? this.newChain(sessionId, requestId);
        // With hopBase > 0 the previous hop already has a row (emitted before the chain was dropped); do not
        // create a second one for it. Otherwise the hop began before capture: keep what the redirect tells us.
        if (chain.hopBase === 0) {
          const orphan = this.newRec(chain, chain.nextHop++, {
            url: String(p.redirectResponse.url ?? ''), method: '', startedAt, sawStart: false,
          });
          orphan.synthetic = true;
          chain.current = orphan.hop;
          orphan.ex.flags.push('incomplete', 'ambiguous-collector');
          this.applyResponse(orphan, p.redirectResponse);
        }
      }
      const previous = chain.current >= 0 ? chain.recs.get(chain.current) : undefined;
      if (previous) {
        this.finishRedirect(chain, previous, p.redirectResponse, p.redirectHasExtraInfo, startedAt, touched);
      }
    } else if (chain && chain.current >= 0 && !chain.recs.get(chain.current)!.finished) {
      // Same requestId restarted without redirectResponse: close the stale row, begin a new hop.
      const stale = chain.recs.get(chain.current)!;
      stale.finished = true;
      addFlag(stale.ex, 'incomplete');
      stale.ex.endedAt = this.opts.now();
      touched.add(stale);
    }

    chain = chain ?? this.newChain(sessionId, requestId);
    chain.done = false;
    chain.lastEventAt = this.opts.now();
    const hop = chain.nextHop++;
    const request = p.request ?? {};
    const rec = this.newRec(chain, hop, {
      url: String(request.url ?? ''), method: String(request.method ?? 'GET'), startedAt, sawStart: true,
    });
    chain.current = hop;
    rec.ex.requestHeaders = headersFromObject(request.headers);
    rec.ex.requestHeadersSource = 'cdp';
    const initiatorOrigin = originOf(p.initiator?.url ?? p.initiator?.stack?.callFrames?.[0]?.url);
    rec.ex.context = {
      startedClock: Number.isFinite(p.wallTime) ? 'browser' : 'observer',
      ...(typeof p.frameId === 'string' && p.frameId ? { frameId: p.frameId } : {}),
      ...(typeof p.initiator?.type === 'string' ? { initiatorType: p.initiator.type } : {}),
      ...(initiatorOrigin ? { initiatorOrigin } : {}),
    };
    if (typeof p.type === 'string') rec.ex.resourceType = p.type;
    this.pairReq(chain, touched);
    this.decideRequestBody(rec, request, actions);
    touched.add(rec);
    for (const t of touched) actions.push(this.upsert(t));
    return actions;
  }

  private onRequestExtra(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chainForExtra(sessionId, p.requestId);
    if (!chain) return [];
    chain.reqExtras.push(p);
    if (chain.reqExtras.length > MAX_EXTRAS_PER_CHAIN) chain.reqExtras.shift();
    chain.lastEventAt = this.opts.now();
    const touched = new Set<Rec>();
    this.pairReq(chain, touched);
    return [...touched].map(rec => this.upsert(rec));
  }

  private onResponseExtra(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chainForExtra(sessionId, p.requestId);
    if (!chain) return [];
    chain.respExtras.push(p);
    if (chain.respExtras.length > MAX_EXTRAS_PER_CHAIN) chain.respExtras.shift();
    chain.lastEventAt = this.opts.now();
    const touched = new Set<Rec>();
    this.pairResp(chain, touched);
    return [...touched].map(rec => this.upsert(rec));
  }

  private onResponseReceived(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chainFor(sessionId, p.requestId);
    chain.lastEventAt = this.opts.now();
    const touched = new Set<Rec>();
    const rec = this.currentRec(chain) ?? this.orphan(chain, p.response?.url);
    this.applyResponse(rec, p.response ?? {});
    if (typeof p.type === 'string') rec.ex.resourceType = p.type;
    rec.sawResponse = true;
    this.setExpectation(chain, rec, p.hasExtraInfo !== false, touched);
    this.pairResp(chain, touched);
    this.pairReq(chain, touched);
    touched.add(rec);
    return [...touched].map(r => this.upsert(r));
  }

  private onServedFromCache(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chains.get(this.chainKey(sessionId, p.requestId));
    const rec = chain && this.currentRec(chain);
    if (!rec) return [];
    chain!.lastEventAt = this.opts.now();
    addFlag(rec.ex, 'from-cache');
    if (!rec.ex.context?.cache) rec.ex.context = { ...rec.ex.context, cache: 'browser' };
    return [this.upsert(rec)];
  }

  private onDataReceived(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chains.get(this.chainKey(sessionId, p.requestId));
    const rec = chain && this.currentRec(chain);
    if (!rec) return [];
    chain!.lastEventAt = this.opts.now();
    const length = Number(p.dataLength);
    if (Number.isFinite(length) && length > 0) rec.decoded += length;
    return [];
  }

  private onLoadingFinished(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chainFor(sessionId, p.requestId);
    chain.lastEventAt = this.opts.now();
    const actions: CorrelatorAction[] = [];
    let rec = this.currentRec(chain);
    let lateOrphan = false;
    if (!rec) { rec = this.orphan(chain); lateOrphan = true; }
    rec.finished = true;
    chain.done = true;
    rec.ex.endedAt = this.opts.now();
    rec.encoded = Number(p.encodedDataLength) || 0;
    this.reconcileStatus(rec);
    if (lateOrphan && !rec.sawResponse) {
      rec.ex.responseBody = bodyInfo('error', `${rec.orphanReason}; response body not tracked`);
    } else {
      this.decideResponseBody(rec, actions);
    }
    actions.push(this.upsert(rec));
    return actions;
  }

  private onLoadingFailed(sessionId: string | undefined, p: any): CorrelatorAction[] {
    const chain = this.chainFor(sessionId, p.requestId);
    chain.lastEventAt = this.opts.now();
    const actions: CorrelatorAction[] = [];
    const rec = this.currentRec(chain) ?? this.orphan(chain);
    rec.finished = true;
    chain.done = true;
    rec.ex.endedAt = this.opts.now();
    const reason = String(p.errorText ?? 'loading failed');
    rec.ex.error = p.blockedReason ? `${reason} (${p.blockedReason})` : reason;
    addFlag(rec.ex, 'failed');
    this.reconcileStatus(rec);
    rec.ex.responseBody = rec.ex.status !== undefined && rec.decoded > 0
      ? bodyInfo('error', `request failed: ${reason}`)
      : bodyInfo('none');
    actions.push(this.upsert(rec));
    return actions;
  }

  // ---- row building -----------------------------------------------------

  private chainKey(sessionId: string | undefined, requestId: string): string {
    return `${sessionId ?? MAIN_SESSION}:${requestId}`;
  }

  private newChain(sessionId: string | undefined, requestId: string): Chain {
    const key = this.chainKey(sessionId, requestId);
    const tomb = this.tombstones.get(key);
    this.tombstones.delete(key);
    const chain: Chain = {
      key, sessionId, requestId, recs: new Map(), current: -1,
      nextHop: tomb?.nextHop ?? 0, hopBase: tomb?.nextHop ?? 0, orphans: tomb?.orphans ?? 0,
      reqExtras: [], respExtras: [], lastEventAt: this.opts.now(), done: false,
    };
    this.chains.set(chain.key, chain);
    this.enforceCaps();
    return chain;
  }

  private chainFor(sessionId: string | undefined, requestId: string): Chain {
    return this.chains.get(this.chainKey(sessionId, requestId)) ?? this.newChain(sessionId, requestId);
  }

  /**
   * ExtraInfo may arrive before its request. For a request whose chain was already dropped it is just late
   * noise: its rows exist and must not be touched, so it does not start a new chain.
   */
  private chainForExtra(sessionId: string | undefined, requestId: string): Chain | undefined {
    const key = this.chainKey(sessionId, requestId);
    const existing = this.chains.get(key);
    if (existing) return existing;
    if (this.tombstones.has(key)) return undefined;
    return this.newChain(sessionId, requestId);
  }

  /** Stub chains (extras that arrived before their request) and finished chains are bounded. */
  private enforceCaps(): void {
    if (this.chains.size <= MAX_CHAINS) return;
    let excess = this.chains.size - MAX_CHAINS;
    for (const [key, chain] of this.chains) {
      if (excess <= 0) break;
      if (this.hasPendingReads(chain)) continue;
      if (chain.done || chain.current < 0) { this.dropChain(chain, key); excess--; }
    }
    let stubs = 0;
    for (const chain of this.chains.values()) if (chain.current < 0) stubs++;
    if (stubs > MAX_STUB_CHAINS) {
      for (const [key, chain] of this.chains) {
        if (stubs <= MAX_STUB_CHAINS) break;
        if (chain.current < 0) { this.dropChain(chain, key); stubs--; }
      }
    }
  }

  private hasPendingReads(chain: Chain): boolean {
    for (const rec of chain.recs.values()) if (rec.pending.size > 0) return true;
    return false;
  }

  private currentRec(chain: Chain): Rec | undefined {
    return chain.current >= 0 ? chain.recs.get(chain.current) : undefined;
  }

  private newRec(
    chain: Chain, hop: number,
    init: { url: string; method: string; startedAt: number; sawStart: boolean },
    idOverride?: string,
  ): Rec {
    const { recordingId, tabId } = this.opts;
    const id = idOverride ?? exchangeId(recordingId, chain.sessionId ?? MAIN_SESSION, chain.requestId, hop);
    const ex: CapturedExchange = {
      id, kind: 'exchange', recordingId, source: 'cdp', tabId, requestId: chain.requestId, redirectHop: hop,
      startedAt: init.startedAt, method: init.method, url: init.url, host: hostOf(init.url),
      requestHeaders: [], requestHeadersSource: 'none',
      requestBody: bodyInfo('none'), responseBody: bodyInfo('none'),
      flags: [...(this.opts.baseFlags ?? [])], inScope: inScope(init.url, this.settings.scope),
      lastAccessedAt: init.startedAt,
      ...(chain.sessionId !== undefined ? { sessionId: chain.sessionId } : {}),
    };
    if (chain.sessionId !== undefined) addFlag(ex, 'child-target');
    const rec: Rec = {
      ex, sessionId: chain.sessionId, requestId: chain.requestId, hop, decoded: 0, encoded: 0,
      finished: false, sawStart: init.sawStart, sawResponse: false, pending: new Set(),
      synthetic: false, declined: false,
    };
    chain.recs.set(hop, rec);
    this.byId.set(id, rec);
    return rec;
  }

  /**
   * Event for a request whose start we never saw: separate row, never merged with anything. When the chain
   * was dropped earlier (stale sweep, grace period, cap) its rows already exist under the plain ids, so the
   * late row gets a distinct `:orphan:n` id and can never overwrite them.
   */
  private orphan(chain: Chain, url?: string): Rec {
    const hop = chain.nextHop++;
    const late = chain.hopBase > 0;
    const idOverride = late
      ? `${[this.opts.recordingId, chain.sessionId ?? MAIN_SESSION, chain.requestId].join(':')}:orphan:${++chain.orphans}`
      : undefined;
    const rec = this.newRec(chain, hop, { url: url ?? '', method: '', startedAt: this.opts.now(), sawStart: false }, idOverride);
    rec.orphanReason = late
      ? 'late event: the request state was already released'
      : 'request started before capture';
    chain.current = hop;
    rec.ex.flags.push('incomplete', 'ambiguous-collector');
    return rec;
  }

  private finishRedirect(
    chain: Chain, rec: Rec, response: any, hasExtraInfo: unknown, nextStartedAt: number, touched: Set<Rec>,
  ): void {
    this.applyResponse(rec, response);
    rec.finished = true;
    rec.sawResponse = true;
    rec.ex.endedAt = nextStartedAt;
    addFlag(rec.ex, 'redirect');
    rec.ex.responseBody = bodyInfo('unavailable-redirect');
    this.setExpectation(chain, rec, hasExtraInfo !== false, touched);
    this.pairResp(chain, touched);
    this.reconcileStatus(rec);
    touched.add(rec);
  }

  private applyResponse(rec: Rec, response: any): void {
    const ex = rec.ex;
    if (typeof response.status === 'number') ex.status = response.status;
    if (typeof response.statusText === 'string') ex.statusText = response.statusText;
    if (ex.responseHeadersSource !== 'cdp-extra') {
      ex.responseHeaders = headersFromObject(response.headers);
      ex.responseHeadersSource = 'cdp';
    }
    if (typeof response.mimeType === 'string' && response.mimeType) ex.mimeType = response.mimeType;
    if (response.remoteIPAddress) {
      ex.remoteAddress = response.remotePort ? `${response.remoteIPAddress}:${response.remotePort}` : String(response.remoteIPAddress);
    }
    const protocol = typeof response.protocol === 'string' ? PROTOCOLS[response.protocol.toLowerCase()] : undefined;
    if (protocol) ex.httpVersion = protocol;
    const declared = Number(getHeader(headersFromObject(response.headers), 'content-length'));
    if (Number.isFinite(declared) && declared > 0) rec.contentLength = declared;
    if (response.fromDiskCache || response.fromPrefetchCache) addFlag(ex, 'from-cache');
    if (response.fromServiceWorker) addFlag(ex, 'from-service-worker');
    const cache = response.fromServiceWorker ? 'service-worker'
      : response.fromDiskCache ? 'disk' : response.fromPrefetchCache ? 'prefetch' : undefined;
    if (cache) ex.context = { ...ex.context, cache };
    this.reconcileStatus(rec);
  }

  // ---- ExtraInfo pairing --------------------------------------------------
  // ExtraInfo events carry no hop index. Only hops that are known to have hit the network get one
  // (redirectHasExtraInfo / hasExtraInfo); internal redirects (HSTS), DNR, service worker and cache hops do
  // not. Buffered events are paired with expecting hops in order; hops synthesized from a redirectResponse
  // never receive one.

  /** The response of `rec` is known: does it have a response ExtraInfo (and, by extension, a request one)? */
  private setExpectation(chain: Chain, rec: Rec, expects: boolean, touched: Set<Rec>): void {
    rec.expectsExtra = expects;
    if (!expects && rec.reqExtra !== undefined) {
      // A request ExtraInfo was paired optimistically with a hop that turned out not to hit the network.
      const extra = rec.reqExtra;
      rec.reqExtra = undefined;
      if (rec.baseRequestHeaders) {
        rec.ex.requestHeaders = rec.baseRequestHeaders.headers;
        rec.ex.requestHeadersSource = rec.baseRequestHeaders.source;
        rec.baseRequestHeaders = undefined;
      }
      chain.reqExtras.unshift(extra);
      touched.add(rec);
      this.pairReq(chain, touched);
    }
  }

  private pairReq(chain: Chain, touched: Set<Rec>): void {
    for (const rec of chain.recs.values()) {
      if (!chain.reqExtras.length) return;
      if (rec.synthetic || rec.expectsExtra === false || rec.reqExtra !== undefined) continue;
      const extra = chain.reqExtras.shift();
      const headers = headersFromExtra(extra);
      rec.reqExtra = extra;
      if (headers.length) {
        rec.baseRequestHeaders = { headers: rec.ex.requestHeaders, source: rec.ex.requestHeadersSource };
        rec.ex.requestHeaders = headers;
        rec.ex.requestHeadersSource = 'cdp-extra';
      }
      touched.add(rec);
    }
  }

  private pairResp(chain: Chain, touched: Set<Rec>): void {
    for (const rec of chain.recs.values()) {
      if (!chain.respExtras.length) return;
      if (rec.expectsExtra !== true || rec.respExtra !== undefined) continue;
      const index = chain.respExtras.findIndex(e => statusCompatible(rec.ex.status, e?.statusCode));
      if (index < 0) {
        // Extras are buffered but none fits this hop: do not guess, say so on the row.
        if (!rec.synthetic && !rec.declined && !rec.ex.flags.includes('ambiguous-collector')) {
          rec.declined = true;
          rec.ex.flags.push('ambiguous-collector');
          touched.add(rec);
        }
        continue;
      }
      const [extra] = chain.respExtras.splice(index, 1);
      rec.respExtra = extra;
      if (rec.synthetic) continue; // consumed so it cannot slide onto the next hop, but never applied
      if (rec.declined) {
        rec.declined = false;
        rec.ex.flags = rec.ex.flags.filter(f => f !== 'ambiguous-collector');
      }
      const headers = headersFromExtra(extra);
      if (headers.length) {
        rec.ex.responseHeaders = headers;
        rec.ex.responseHeadersSource = 'cdp-extra';
      }
      if (typeof extra.statusCode === 'number') rec.wire = extra.statusCode;
      this.reconcileStatus(rec);
      touched.add(rec);
    }
  }

  /** `status` is what the page saw (responseReceived); `wireStatus` is what came over the wire. Both are kept. */
  private reconcileStatus(rec: Rec): void {
    const { ex } = rec;
    if (rec.wire === undefined) return;
    if (ex.status === undefined) {
      if (rec.finished) ex.status = rec.wire;
      return;
    }
    if (ex.status !== rec.wire) {
      ex.wireStatus = rec.wire;
      if (rec.wire === 304) addFlag(ex, 'not-modified');
    }
  }

  // ---- bodies -----------------------------------------------------------

  private decideRequestBody(rec: Rec, request: any, actions: CorrelatorAction[]): void {
    const { ex } = rec;
    const entries: any[] | undefined = Array.isArray(request.postDataEntries) ? request.postDataEntries : undefined;
    const direct = (entries?.length ? bytesFromEntries(entries) : undefined)
      ?? (typeof request.postData === 'string' ? utf8Encode(request.postData) : undefined);
    const hasBody = direct !== undefined || request.hasPostData === true || !!entries?.length;
    if (!hasBody) return;
    const skip = this.skipReason(ex, getHeader(ex.requestHeaders, 'content-type'));
    if (skip) { ex.requestBody = skip; return; }
    if (direct) {
      if (direct.length > this.settings.maxBodyBytes) {
        ex.requestBody = bodyInfo('skipped-too-large',
          `request body ${direct.length} bytes exceeds limit ${this.settings.maxBodyBytes}`);
        ex.requestBody.size = direct.length;
        return;
      }
      const bodyId = `${ex.id}:request`;
      const mimeType = getHeader(ex.requestHeaders, 'content-type');
      ex.requestBody = { state: 'captured', size: direct.length, bodyId, ...(mimeType ? { mimeType } : {}) };
      actions.push({ type: 'store-body', exchangeId: ex.id, part: 'request', bodyId, data: direct, ...(mimeType ? { mimeType } : {}) });
      return;
    }
    ex.requestBody = bodyInfo('pending');
    rec.pending.add('request');
    actions.push({ type: 'read-request-body', exchangeId: ex.id, requestId: rec.requestId,
      ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}) });
  }

  private decideResponseBody(rec: Rec, actions: CorrelatorAction[]): void {
    const { ex } = rec;
    const status = ex.status;
    if (ex.method === 'HEAD' || status === 204 || status === 304 || (status !== undefined && status >= 100 && status < 200)) {
      ex.responseBody = bodyInfo('none');
      return;
    }
    if (ex.status === undefined) {
      ex.responseBody = bodyInfo('none');
      return;
    }
    const skip = this.skipReason(ex, ex.mimeType);
    if (skip) { ex.responseBody = skip; return; }
    // Decoded size = sum of dataReceived.dataLength. Cache hits emit no dataReceived: fall back to the
    // encoded length / Content-Length as a hint for the size check; the real size is verified after the read.
    const hint = rec.decoded > 0 ? rec.decoded : Math.max(rec.encoded, rec.contentLength ?? 0);
    if (hint > this.settings.maxBodyBytes) {
      ex.responseBody = { state: 'skipped-too-large', size: hint,
        reason: `decoded size ${hint} bytes exceeds limit ${this.settings.maxBodyBytes} (encoded ${rec.encoded})` };
      return;
    }
    ex.responseBody = bodyInfo('pending');
    rec.pending.add('response');
    // The budget reserves memory for the read. With an unknown decoded size the only safe bound is the limit.
    const expectedSize = rec.decoded > 0 ? rec.decoded : this.settings.maxBodyBytes;
    actions.push({ type: 'read-response-body', exchangeId: ex.id, requestId: rec.requestId, expectedSize,
      ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}) });
  }

  private skipReason(ex: CapturedExchange, mime: string | undefined) {
    if (this.settings.bodiesOnlyInScope && !ex.inScope) return bodyInfo('skipped-out-of-scope', 'URL is outside the scope');
    if (!mimeAllowed(mime, this.settings.bodyMimeAllowlist)) {
      return bodyInfo('skipped-mime', mime ? `MIME type ${mime} is not allowed` : 'no MIME type');
    }
    return undefined;
  }

  // ---- housekeeping -----------------------------------------------------

  private upsert(rec: Rec): CorrelatorAction {
    return { type: 'upsert', exchange: snapshot(rec.ex) };
  }

  private dropChain(chain: Chain, key = chain.key): void {
    for (const rec of chain.recs.values()) this.byId.delete(rec.ex.id);
    this.chains.delete(key);
    if (this.released.length < MAX_RELEASED) this.released.push(key);
    if (chain.nextHop > 0) {
      // Remember how far the numbering got: a late event must not reuse an id that was already emitted.
      this.tombstones.delete(key);
      this.tombstones.set(key, { nextHop: chain.nextHop, orphans: chain.orphans, at: this.opts.now() });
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

  private sweep(olderThanMs: number, force: boolean, only?: (chain: Chain) => boolean): CorrelatorAction[] {
    const actions: CorrelatorAction[] = [];
    const now = this.opts.now();
    for (const [key, chain] of [...this.chains]) {
      if (only && !only(chain)) continue;
      const inFlightReads = this.hasPendingReads(chain);
      if (inFlightReads && !force) continue;
      if (chain.done && !inFlightReads) {
        if (force || chain.lastEventAt <= now - Math.min(olderThanMs, DONE_CHAIN_GRACE_MS)) this.dropChain(chain, key);
        continue;
      }
      if (!chain.done && !force && chain.lastEventAt > now - olderThanMs) continue;
      for (const rec of chain.recs.values()) {
        let changed = false;
        if (!rec.finished) {
          rec.finished = true;
          addFlag(rec.ex, 'incomplete');
          rec.ex.endedAt = now;
          changed = true;
        }
        for (const part of rec.pending) {
          const info = bodyInfo('error', 'capture ended before the body was read');
          if (part === 'response') rec.ex.responseBody = info; else rec.ex.requestBody = info;
          changed = true;
        }
        rec.pending.clear();
        if (changed) actions.push(this.upsert(rec));
      }
      this.dropChain(chain, key);
    }
    return actions;
  }
}
