/**
 * Intercept (M11): pauses requests of a cdp-captured tab through the CDP Fetch domain so the user can
 * forward (optionally edited), drop, or let them through. MV3 has no blocking webRequest, so this is the
 * only way to pause-and-edit; it therefore works only on tabs captured in debugger (cdp) mode.
 *
 * Fetch events arrive via CdpSource.onFetchEvent. Resolving a paused request is a single Fetch command
 * (continueRequest / failRequest) sent to the exact tab + child session the request paused on. The service
 * never stores bodies and never retries a send — a resolve that fails (target gone) just drops the entry.
 */
import { base64Encode, utf8Encode } from '../../core/bytes';
import { buildContinueParams, renderPausedRaw } from '../../core/intercept/edit';
import type { Header } from '../../core/http/types';
import type { PortMessage } from '../../shared/messages';
import type { InterceptedRequest, InterceptTabState } from '../../shared/model';

type SendTarget = { tabId: number; sessionId?: string };

export interface InterceptCdp {
  has(tabId: number): boolean;
  setFetchEnabled(tabId: number, enabled: boolean): Promise<void>;
}
export interface InterceptServiceDeps {
  cdp: InterceptCdp;
  /** chrome.debugger.sendCommand, injected so the queue logic stays testable. */
  send: (target: SendTarget, method: string, params?: Record<string, unknown>) => Promise<unknown>;
  broadcast: (message: PortMessage) => void;
  now?: () => number;
}

interface Pending {
  request: InterceptedRequest;
  sessionId?: string;
  scheme: 'http' | 'https';
}
interface TabState {
  enabled: boolean;
  pending: Map<string, Pending>;
}

function toHeaders(raw: unknown): Header[] {
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw as Record<string, unknown>).map(([name, value]) => ({ name, value: String(value) }));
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
    const p = (params ?? {}) as { requestId?: unknown; resourceType?: unknown;
      request?: { method?: string; url?: string; headers?: unknown; postData?: string } };
    const id = p.requestId;
    const req = p.request;
    if (typeof id !== 'string' || !req || typeof req.url !== 'string') return;
    const state = this.tabs.get(tabId);
    if (!state || !state.enabled) {
      // Not arming (disabled or raced): let it through so the page never stalls.
      void this.deps.send({ tabId, ...(sessionId ? { sessionId } : {}) }, 'Fetch.continueRequest', { requestId: id })
        .catch(() => undefined);
      return;
    }
    const scheme = req.url.startsWith('http://') ? 'http' : 'https';
    const postDataB64 = typeof req.postData === 'string' ? base64Encode(utf8Encode(req.postData)) : undefined;
    const raw = renderPausedRaw({ method: req.method ?? 'GET', url: req.url, headers: toHeaders(req.headers),
      ...(postDataB64 ? { postDataB64 } : {}) });
    const request: InterceptedRequest = {
      id, tabId, method: req.method ?? 'GET', url: req.url, raw, pausedAt: this.now(),
      ...(typeof p.resourceType === 'string' ? { resourceType: p.resourceType } : {}),
    };
    state.pending.set(id, { request, scheme, ...(sessionId ? { sessionId } : {}) });
    this.deps.broadcast({ type: 'intercept-paused', request });
  }

  /** Forwards one paused request. `raw` (when given) replaces it; a parse error leaves it paused and throws. */
  async forward(tabId: number, id: string, raw?: string): Promise<void> {
    const state = this.tabs.get(tabId);
    const entry = state?.pending.get(id);
    if (!state || !entry) return;
    let params: Record<string, unknown> = { requestId: id };
    if (raw !== undefined) {
      const built = buildContinueParams(raw, { scheme: entry.scheme });
      if (!built.ok) throw new Error(built.error);
      params = { requestId: id, ...built.params };
    }
    state.pending.delete(id);
    const target: SendTarget = { tabId, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) };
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

  private ensure(tabId: number): TabState {
    let state = this.tabs.get(tabId);
    if (!state) { state = { enabled: false, pending: new Map() }; this.tabs.set(tabId, state); }
    return state;
  }

  private broadcastState(): void {
    this.deps.broadcast({ type: 'intercept-state', tabs: this.state().tabs });
  }
}
