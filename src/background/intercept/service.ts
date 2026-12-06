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
  getSettings?: () => { matchReplaceRules: MatchReplaceRule[] };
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
    if (!state || !state.enabled) {
      // Not arming (disabled or raced): let it through so the page never stalls.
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
    const rules = this.rules('response');
    if (rules.length) {
      const needBody = rules.some(r => r.part === 'body');
      let body = '';
      if (needBody) {
        const read = await this.readResponseBody(target, id);
        if (read === null || this.tabs.get(tabId) !== state || !state.enabled) {
          // Raced disabled/closed, or the body read failed: let the response through untouched.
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
          void this.deps.send(target, 'Fetch.fulfillRequest', {
            requestId: id, responseCode: parsed.responseCode, responseHeaders: parsed.responseHeaders,
            ...(parsed.body ? { body: parsed.body } : {}),
          }).catch(() => undefined);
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

  /** Reads a paused response body, returning its bytes, or null when the read failed. */
  private async readResponseBody(target: SendTarget, id: string): Promise<Uint8Array | null> {
    try {
      const reply = (await this.deps.send(target, 'Fetch.getResponseBody', { requestId: id })) as
        { body?: string; base64Encoded?: boolean } | undefined;
      if (!reply || typeof reply.body !== 'string') return new Uint8Array();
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
    const bytes = await this.readResponseBody(target, id);
    // entry.request.raw is the head ending in a blank line; appending the decoded body yields the full message.
    return bytes && bytes.length ? entry.request.raw + utf8Decode(bytes) : entry.request.raw;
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
        params = { requestId: id, responseCode: parsed.responseCode, responseHeaders: parsed.responseHeaders,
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
