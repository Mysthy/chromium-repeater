/**
 * Intercept (M11 + §1): pauses requests AND responses of a cdp-captured tab through the CDP Fetch domain so the
 * user can forward (optionally edited), drop, or let them through. MV3 has no blocking webRequest, so this is the
 * only way to pause-and-edit; it therefore works only on tabs captured in debugger (cdp) mode.
 *
 * Fetch events arrive via CdpSource.onFetchEvent. A Fetch.requestPaused event carrying a responseStatusCode or
 * responseErrorReason is a RESPONSE pause; otherwise it is a REQUEST pause (the same path carries both). A
 * request pause resolves with Fetch.continueRequest / failRequest; a response pause with Fetch.fulfillRequest
 * (edited), Fetch.continueResponse (unedited) or Fetch.failRequest (drop). Response bodies are read lazily
 * through Fetch.getResponseBody when the user opens the entry — the service never stores bodies.
 *
 * §1B Match & Replace: before a pause is queued to the UI, enabled rules for the phase run over a plain string
 * view of the message; if any rule rewrites it, the pause resolves immediately with the patch and is never
 * enqueued. Manual pauses keep working when no rule matches.
 */
import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../../core/bytes';
import { buildContinueParams, renderPausedRaw } from '../../core/intercept/edit';
import { parseForwardedResponse, renderPausedResponse } from '../../core/intercept/response';
import { applyRules, headersToText, targetChanged, type MatchReplacePhase, type MatchReplaceRule,
  type MatchReplaceTarget } from '../../core/intercept/rules';
import type { Header } from '../../core/http/types';
import { inScope, type Scope } from '../../core/scope';
import type { PortMessage } from '../../shared/messages';
import type { InterceptedRequest, InterceptTabState } from '../../shared/model';

type SendTarget = { tabId: number; sessionId?: string };
type Phase = 'request' | 'response';

export interface InterceptCdp {
  has(tabId: number): boolean;
  setFetchEnabled(tabId: number, enabled: boolean): Promise<void>;
}
export interface InterceptServiceDeps {
  cdp: InterceptCdp;
  /** chrome.debugger.sendCommand, injected so the queue logic stays testable. Returns the command reply. */
  send: (target: SendTarget, method: string, params?: Record<string, unknown>) => Promise<unknown>;
  broadcast: (message: PortMessage) => void;
  /** Supplies the Match & Replace rules (from Settings). Optional: no rules means purely manual intercept. */
  getSettings?: () => { matchReplaceRules: MatchReplaceRule[]; scope?: Scope; maxBodyBytes?: number };
  now?: () => number;
}

interface Pending {
  request: InterceptedRequest;
  phase: Phase;
  sessionId?: string;
  scheme: 'http' | 'https';
}
interface TabState {
  enabled: boolean;
  pending: Map<string, Pending>;
}

/** Default ceiling for a response body read through Fetch.getResponseBody when Settings supplies none. */
export const INTERCEPT_DEFAULT_MAX_BODY = 5 * 1024 * 1024;

/** Response MIME types whose body may be decoded as text for Match & Replace (everything else is left untouched). */
export function isTextualMime(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return mime.startsWith('text/')
    || /^application\/(?:[\w.+-]*\+)?(?:json|xml)$/.test(mime)
    || mime === 'application/javascript' || mime === 'application/ecmascript'
    || mime === 'application/x-javascript' || mime === 'application/x-www-form-urlencoded'
    || mime === 'image/svg+xml';
}

function headerValue(headers: Header[], name: string): string | undefined {
  const lower = name.toLowerCase();
  return headers.find(h => h.name.toLowerCase() === lower)?.value;
}

/** Drops Content-Length / Content-Encoding from forwarded headers: the body CDP receives is the decoded payload. */
function withoutLengthHeaders(headers: { name: string; value: string }[]): { name: string; value: string }[] {
  return headers.filter(h => !/^(content-length|content-encoding)$/i.test(h.name.trim()));
}

/** Header lines of a rendered response head (status line skipped). */
function parseResponseHeaders(raw: string): Header[] {
  const head = raw.split(/\r?\n\r?\n/, 1)[0] ?? '';
  return head.split(/\r?\n/).slice(1).flatMap(line => {
    const i = line.indexOf(':');
    return i > 0 ? [{ name: line.slice(0, i).trim(), value: line.slice(i + 1).trim() }] : [];
  });
}

/** CDP request headers arrive as a {name: value} map. */
function toHeaders(raw: unknown): Header[] {
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw as Record<string, unknown>).map(([name, value]) => ({ name, value: String(value) }));
}
/** CDP response headers (Fetch.requestPaused.responseHeaders) arrive as an array of {name, value} entries. */
function toResponseHeaders(raw: unknown): Header[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((h): h is { name?: unknown; value?: unknown } => !!h && typeof h === 'object')
    .map(h => ({ name: String(h.name ?? ''), value: String(h.value ?? '') }));
}

interface PausedParams {
  requestId?: unknown;
  resourceType?: unknown;
  request?: { method?: string; url?: string; headers?: unknown; postData?: string };
  responseStatusCode?: unknown;
  responseStatusText?: unknown;
  responseErrorReason?: unknown;
  responseHeaders?: unknown;
}

export class InterceptService {
  private readonly tabs = new Map<number, TabState>();
  private readonly now: () => number;

  constructor(private readonly deps: InterceptServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  state(): { tabs: InterceptTabState[]; pending: InterceptedRequest[] } {
    const tabs: InterceptTabState[] = [];
    const pending: InterceptedRequest[] = [];
    for (const [tabId, state] of this.tabs) {
      tabs.push({ tabId, enabled: state.enabled });
      for (const p of state.pending.values()) pending.push(p.request);
    }
    return { tabs, pending };
  }

  async enable(tabId: number): Promise<void> {
    if (!this.deps.cdp.has(tabId)) {
      throw new Error('Intercept needs debugger capture: start recording this tab in debugger mode first');
    }
    const state = this.ensure(tabId);
    if (state.enabled) return;
    await this.deps.cdp.setFetchEnabled(tabId, true);
    state.enabled = true;
    this.broadcastState();
  }

  /** Stops arming new requests and forwards whatever is still paused, unmodified, so nothing hangs. */
  async disable(tabId: number): Promise<void> {
    const state = this.tabs.get(tabId);
    if (!state) return;
    state.enabled = false;
    await this.forwardAll(tabId);
    try { await this.deps.cdp.setFetchEnabled(tabId, false); } catch { /* tab may be gone */ }
    this.broadcastState();
  }

  onFetchEvent(tabId: number, sessionId: string | undefined, method: string, params: unknown): void {
    if (method !== 'Fetch.requestPaused') return;
    const p = (params ?? {}) as PausedParams;
    const id = p.requestId;
    const req = p.request;
    if (typeof id !== 'string' || !req || typeof req.url !== 'string') return;
    const isResponse = typeof p.responseStatusCode === 'number' || typeof p.responseErrorReason === 'string';
    const target: SendTarget = { tabId, ...(sessionId ? { sessionId } : {}) };
    const state = this.tabs.get(tabId);
    if (!state || !state.enabled || !this.inScope(req.url)) {
      // Not arming (disabled, raced, or outside Settings → Scope): let it through so the page never stalls and no
      // rule ever touches (or injects credentials into) third-party traffic.
      const pass = isResponse ? 'Fetch.continueResponse' : 'Fetch.continueRequest';
      void this.deps.send(target, pass, { requestId: id }).catch(() => undefined);
      return;
    }
    if (isResponse) {
      void this.handleResponsePaused(tabId, state, target, sessionId, id, req, p).catch(() => undefined);
    } else {
      this.handleRequestPaused(tabId, state, target, sessionId, id, req, p);
    }
  }

  // ---- request pauses ----------------------------------------------------

  private handleRequestPaused(tabId: number, state: TabState, target: SendTarget, sessionId: string | undefined,
    id: string, req: NonNullable<PausedParams['request']>, p: PausedParams): void {
    const scheme = req.url!.startsWith('http://') ? 'http' : 'https';
    const headers = toHeaders(req.headers);
    const body = typeof req.postData === 'string' ? req.postData : '';
    // §1B: run enabled request rules; a rewrite resolves immediately without a UI stop.
    const rules = this.rules('request');
    if (rules.length) {
      const base: MatchReplaceTarget = { method: req.method ?? 'GET', url: req.url!, headers: headersToText(headers), body, status: '' };
      const patched = applyRules(rules, base);
      if (targetChanged(patched, base)) {
        const built = buildContinueParams(this.buildRequestRaw(patched), { scheme });
        if (built.ok) {
          void this.deps.send(target, 'Fetch.continueRequest', { requestId: id, ...built.params }).catch(() => undefined);
          return; // handled silently, never enqueued
        }
        // A rule produced an unparseable request: fall through to a manual pause rather than dropping it.
      }
    }
    const postDataB64 = body ? base64Encode(utf8Encode(body)) : undefined;
    const raw = renderPausedRaw({ method: req.method ?? 'GET', url: req.url!, headers,
      ...(postDataB64 ? { postDataB64 } : {}) });
    const request: InterceptedRequest = {
      id, tabId, method: req.method ?? 'GET', url: req.url!, raw, pausedAt: this.now(), phase: 'request',
      ...(typeof p.resourceType === 'string' ? { resourceType: p.resourceType } : {}),
    };
    state.pending.set(id, { request, phase: 'request', scheme, ...(sessionId ? { sessionId } : {}) });
    this.deps.broadcast({ type: 'intercept-paused', request });
  }

  // ---- response pauses ---------------------------------------------------

  private async handleResponsePaused(tabId: number, state: TabState, target: SendTarget, sessionId: string | undefined,
    id: string, req: NonNullable<PausedParams['request']>, p: PausedParams): Promise<void> {
    const scheme = req.url!.startsWith('http://') ? 'http' : 'https';
    const status = typeof p.responseStatusCode === 'number' ? p.responseStatusCode : 0;
    const statusText = typeof p.responseStatusText === 'string' ? p.responseStatusText : '';
    const headers = toResponseHeaders(p.responseHeaders);
    // §1B: run enabled response rules; the body is read only when a 'body' rule needs it.
    let rules = this.rules('response');
    if (rules.length && rules.some(r => r.part === 'body') && !this.bodyRewritable(headers)) {
      // Binary or oversized body: never decode it as text. Header/status rules still apply.
      rules = rules.filter(r => r.part !== 'body');
    }
    if (rules.length) {
      const needBody = rules.some(r => r.part === 'body');
      let body = '';
      if (needBody) {
        const read = await this.readResponseBody(target, id);
        if (read === null || this.tabs.get(tabId) !== state || !state.enabled) {
          // Raced disabled/closed, the body read failed or exceeded the cap: let the response through untouched.
          void this.deps.send(target, 'Fetch.continueResponse', { requestId: id }).catch(() => undefined);
          return;
        }
        body = utf8Decode(read);
      }
      const base: MatchReplaceTarget = { method: req.method ?? '', url: req.url!, headers: headersToText(headers), body, status: String(status) };
      const patched = applyRules(rules, base);
      if (targetChanged(patched, base)) {
        const parsed = parseForwardedResponse(this.buildResponseRaw(patched, statusText));
        if (parsed.ok) {
          if (needBody) {
            // The whole body was read, so fulfilling is safe; the stale length/encoding headers are dropped.
            void this.deps.send(target, 'Fetch.fulfillRequest', {
              requestId: id, responseCode: parsed.responseCode,
              responseHeaders: withoutLengthHeaders(parsed.responseHeaders),
              ...(parsed.body ? { body: parsed.body } : {}),
            }).catch(() => undefined);
          } else {
            // Head-only rewrite: continueResponse keeps the server's body (fulfillRequest would synthesize an empty one).
            void this.deps.send(target, 'Fetch.continueResponse', {
              requestId: id, responseCode: parsed.responseCode,
              ...(statusText && parsed.responseCode === status ? { responsePhrase: statusText } : {}),
              responseHeaders: parsed.responseHeaders,
            }).catch(() => undefined);
          }
          return; // handled silently, never enqueued
        }
        // A rule produced an unparseable response: fall through to a manual pause.
      }
    }
    // Enqueue as a manual response pause: head only, the body is fetched when the user opens it.
    const raw = renderPausedResponse({ status, ...(statusText ? { statusText } : {}), headers });
    const request: InterceptedRequest = {
      id, tabId, method: req.method ?? 'GET', url: req.url!, raw, pausedAt: this.now(), phase: 'response', status,
      ...(statusText ? { statusText } : {}),
      ...(typeof p.resourceType === 'string' ? { resourceType: p.resourceType } : {}),
    };
    state.pending.set(id, { request, phase: 'response', scheme, ...(sessionId ? { sessionId } : {}) });
    this.deps.broadcast({ type: 'intercept-paused', request });
  }

  private maxBody(): number {
    const max = this.deps.getSettings?.().maxBodyBytes;
    return typeof max === 'number' && max > 0 ? max : INTERCEPT_DEFAULT_MAX_BODY;
  }

  /** True when a declared Content-Length is missing or within the body cap. */
  private withinCap(headers: Header[]): boolean {
    const declared = Number(headerValue(headers, 'content-length'));
    return !Number.isFinite(declared) || declared <= this.maxBody();
  }

  /** A body rule may rewrite this response: textual MIME and not declared larger than the cap. */
  private bodyRewritable(headers: Header[]): boolean {
    return isTextualMime(headerValue(headers, 'content-type')) && this.withinCap(headers);
  }

  private inScope(url: string): boolean {
    const scope = this.deps.getSettings?.().scope;
    if (!scope) return true;
    try { return inScope(url, scope); } catch { return true; }
  }

  /** Reads a paused response body, returning its bytes, or null when the read failed or exceeded the cap. */
  private async readResponseBody(target: SendTarget, id: string): Promise<Uint8Array | null> {
    try {
      const reply = (await this.deps.send(target, 'Fetch.getResponseBody', { requestId: id })) as
        { body?: string; base64Encoded?: boolean } | undefined;
      if (!reply || typeof reply.body !== 'string') return new Uint8Array();
      // base64 is 4/3 of the payload: reject before decoding when the encoded form is already too big.
      if ((reply.base64Encoded ? reply.body.length * 3 / 4 : reply.body.length) > this.maxBody()) return null;
      return reply.base64Encoded ? base64Decode(reply.body) : utf8Encode(reply.body);
    } catch {
      return null;
    }
  }

  /** Response pauses only: reads the body now and returns the full editable raw response (head + body). */
  async responseBody(tabId: number, id: string): Promise<string> {
    const entry = this.tabs.get(tabId)?.pending.get(id);
    if (!entry || entry.phase !== 'response') return entry?.request.raw ?? '';
    const target: SendTarget = { tabId, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) };
    const headers = parseResponseHeaders(entry.request.raw);
    if (!this.withinCap(headers)) {
      throw new Error('The response body is larger than the body limit (Settings); forward it unedited.');
    }
    if (headerValue(headers, 'content-type') !== undefined && !isTextualMime(headerValue(headers, 'content-type'))) {
      throw new Error('Binary response bodies cannot be edited as text; forward it unedited.');
    }
    const bytes = await this.readResponseBody(target, id);
    if (bytes === null) throw new Error('The response body could not be read or exceeds the body limit; forward it unedited.');
    // entry.request.raw is the head ending in a blank line; appending the decoded body yields the full message.
    return bytes.length ? entry.request.raw + utf8Decode(bytes) : entry.request.raw;
  }

  // ---- resolve -----------------------------------------------------------

  /** Forwards one paused request/response. `raw` (when given) replaces it; a parse error leaves it paused and throws. */
  async forward(tabId: number, id: string, raw?: string): Promise<void> {
    const state = this.tabs.get(tabId);
    const entry = state?.pending.get(id);
    if (!state || !entry) return;
    const target: SendTarget = { tabId, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) };
    if (entry.phase === 'response') {
      let method = 'Fetch.continueResponse';
      let params: Record<string, unknown> = { requestId: id };
      if (raw !== undefined) {
        const parsed = parseForwardedResponse(raw);
        if (!parsed.ok) throw new Error(parsed.error);
        method = 'Fetch.fulfillRequest';
        params = { requestId: id, responseCode: parsed.responseCode,
          responseHeaders: withoutLengthHeaders(parsed.responseHeaders),
          ...(parsed.body ? { body: parsed.body } : {}) };
      }
      state.pending.delete(id);
      try { await this.deps.send(target, method, params); } catch { /* target gone */ }
      this.deps.broadcast({ type: 'intercept-resolved', tabId, id, action: 'forward' });
      return;
    }
    let params: Record<string, unknown> = { requestId: id };
    if (raw !== undefined) {
      const built = buildContinueParams(raw, { scheme: entry.scheme });
      if (!built.ok) throw new Error(built.error);
      params = { requestId: id, ...built.params };
    }
    state.pending.delete(id);
    try { await this.deps.send(target, 'Fetch.continueRequest', params); } catch { /* target gone */ }
    this.deps.broadcast({ type: 'intercept-resolved', tabId, id, action: 'forward' });
  }

  async drop(tabId: number, id: string): Promise<void> {
    const state = this.tabs.get(tabId);
    const entry = state?.pending.get(id);
    if (!state || !entry) return;
    state.pending.delete(id);
    const target: SendTarget = { tabId, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) };
    try { await this.deps.send(target, 'Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' }); }
    catch { /* target gone */ }
    this.deps.broadcast({ type: 'intercept-resolved', tabId, id, action: 'drop' });
  }

  async forwardAll(tabId: number): Promise<void> {
    const state = this.tabs.get(tabId);
    if (!state) return;
    for (const id of [...state.pending.keys()]) await this.forward(tabId, id);
  }

  /** A recorded tab is gone (closed, detached, capture stopped): forget its intercept state. */
  closeTab(tabId: number): void {
    if (this.tabs.delete(tabId)) this.broadcastState();
  }

  // ---- internals ---------------------------------------------------------

  private rules(phase: MatchReplacePhase): MatchReplaceRule[] {
    const all = this.deps.getSettings?.().matchReplaceRules ?? [];
    return all.filter(r => r.enabled && r.phase === phase);
  }

  /** Builds a raw request from a patched target (absolute-form target line, so a Host header is optional). */
  private buildRequestRaw(t: MatchReplaceTarget): string {
    const head = t.headers ? `${t.method} ${t.url} HTTP/1.1\r\n${t.headers}\r\n\r\n` : `${t.method} ${t.url} HTTP/1.1\r\n\r\n`;
    return head + t.body;
  }

  private buildResponseRaw(t: MatchReplaceTarget, statusText: string): string {
    const line = `HTTP/1.1 ${t.status}${statusText ? ' ' + statusText : ''}`;
    const head = t.headers ? `${line}\r\n${t.headers}\r\n\r\n` : `${line}\r\n\r\n`;
    return head + t.body;
  }

  private ensure(tabId: number): TabState {
    let state = this.tabs.get(tabId);
    if (!state) { state = { enabled: false, pending: new Map() }; this.tabs.set(tabId, state); }
    return state;
  }

  private broadcastState(): void {
    this.deps.broadcast({ type: 'intercept-state', tabs: this.state().tabs });
  }
}
