/**
 * chrome.debugger adapter: attaches to tabs the user opted in, feeds Network events into a per-tab
 * CdpCorrelator and executes body reads through the extension-wide BodyBudget.
 */
import { base64Decode, utf8Encode } from '../../core/bytes';
import type { BodyRecord, ExchangeFlag } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import type { WebSocketMode } from '../../shared/websocket';
import { BASE64_OVERHEAD, BodyBudget } from './body-budget';
import { CdpCorrelator } from './cdp-correlator';
import type { CollectorRegistry } from './collector-registry';
import type { BodyReadResult, CaptureSink, CorrelatorAction } from './types';
import { WebSocketCapture, type WriteWebSocket } from './websocket-capture';

const CDP_VERSION = '1.3';
const BUDGET_TIMEOUT_MS = 30_000;
const STALE_MS = 120_000;
const SWEEP_EVERY_MS = 30_000;
/**
 * Targets that auto-attach brings in and that we record: the tab's own frames and its dedicated workers.
 * service_worker and shared_worker are deliberately NOT here. They are shared by several tabs (and
 * origins), so enabling Network on them would record traffic of tabs the user never opted in. Known
 * limitation (README): requests made by a service worker or shared worker are not captured; requests of
 * the page that a service worker answers are still seen from the page target.
 */
const CHILD_TARGET_TYPES = new Set(['page', 'iframe', 'worker']);
/**
 * Pause both stages: every request before it is sent (Request stage) and every response before it reaches the
 * page (Response stage). A Fetch.requestPaused event carrying a responseStatusCode/responseErrorReason is a
 * response pause; the InterceptService tells them apart and resolves each with the matching Fetch command.
 */
const FETCH_PARAMS = { patterns: [{ requestStage: 'Request' as const }, { requestStage: 'Response' as const }] };

export interface CdpSourceDeps {
  registry: CollectorRegistry;
  budget: () => BodyBudget;
  getSettings: () => Settings;
  sink: CaptureSink;
  writeSocket: WriteWebSocket;
  now?: () => number;
  /** Called when the debugger detached on its own (user cancel, tab closed, devtools...). */
  onDetached: (tabId: number, reason: string) => void;
  /** Called for every event of a tab, to track lastEventAt. */
  onActivity?: (tabId: number) => void;
  /** Fetch-domain events (intercept). sessionId names the child target the request paused on, if any. */
  onFetchEvent?: (tabId: number, sessionId: string | undefined, method: string, params: unknown) => void;
}

interface TabSession {
  tabId: number;
  recordingId: string;
  correlator: CdpCorrelator;
  sockets?: WebSocketCapture;
  children: Set<string>;
  lastSweepAt: number;
  /** Intercept is arming this tab: Fetch.enable is (re)applied to the main target and every child. */
  fetch: boolean;
}

type Debuggee = chrome.debugger.Debuggee;
type DebuggerSession = chrome.debugger.DebuggerSession;

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class CdpSource {
  private readonly sessions = new Map<number, TabSession>();
  /** start() calls whose attach has not finished yet. stop() waits for them. */
  private readonly starting = new Map<number, Promise<void>>();
  private readonly deps: CdpSourceDeps;
  private readonly now: () => number;

  constructor(deps: CdpSourceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  has(tabId: number): boolean {
    return this.sessions.has(tabId);
  }

  updateSettings(settings: Settings): void {
    for (const session of this.sessions.values()) session.correlator.updateSettings(settings);
  }

  async start(tabId: number, opts: { recordingId: string; flags?: ExchangeFlag[]; webSocketMode?: WebSocketMode }): Promise<void> {
    if (this.sessions.has(tabId) || this.starting.has(tabId)) throw new Error('Already capturing this tab');
    const settings = this.deps.getSettings();
    const session: TabSession = {
      tabId, recordingId: opts.recordingId, children: new Set(), lastSweepAt: this.now(), fetch: false,
      correlator: new CdpCorrelator({ recordingId: opts.recordingId, tabId, settings, now: this.now,
        ...(opts.flags ? { baseFlags: opts.flags } : {}) }),
      ...(opts.webSocketMode ? { sockets: new WebSocketCapture(opts.recordingId, tabId, opts.webSocketMode, this.deps.writeSocket) } : {}),
    };
    this.sessions.set(tabId, session);
    const attaching = this.attach(tabId, settings);
    const settled = attaching.then(() => undefined, () => undefined);
    this.starting.set(tabId, settled);
    try {
      await attaching;
    } catch (error) {
      if (this.sessions.get(tabId) === session) {
        this.sessions.delete(tabId);
        session.sockets?.endAll('interrupted', this.now());
      }
      throw error;
    } finally {
      if (this.starting.get(tabId) === settled) this.starting.delete(tabId);
    }
  }

  private async attach(tabId: number, settings: Settings): Promise<void> {
    const enableParams = networkEnableParams(settings);
    try {
      await chrome.debugger.attach({ tabId }, CDP_VERSION);
    } catch (error) {
      // After a service worker restart the attachment may still be ours. A command only succeeds if it is.
      if (!/already attached/i.test(errorMessage(error))) throw error;
      try { await chrome.debugger.sendCommand({ tabId }, 'Network.enable', enableParams); } catch { throw error; }
      // The previous worker may have left Fetch interception on; requests paused for it would never be resumed by
      // this one. Fetch.disable releases them and leaves the new session with fetch === false, as it believes.
      try { await chrome.debugger.sendCommand({ tabId }, 'Fetch.disable'); } catch { /* not enabled */ }
    }
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Network.enable', enableParams);
      await chrome.debugger.sendCommand({ tabId }, 'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    } catch (error) {
      try { await chrome.debugger.detach({ tabId }); } catch { /* ignore */ }
      throw error;
    }
  }

  /** User/extension initiated stop. Never triggers onDetached. Waits for an attach that is still in flight. */
  async stop(tabId: number, socketStatus: 'stopped' | 'tab-closed' = 'stopped'): Promise<void> {
    const pending = this.starting.get(tabId);
    if (pending) await pending;
    const session = this.sessions.get(tabId);
    if (!session) return;
    this.sessions.delete(tabId);
    session.sockets?.endAll(socketStatus, this.now());
    this.finish(session);
    try { await chrome.debugger.detach({ tabId }); } catch { /* already detached */ }
  }

  handleDetach(source: Debuggee, reason: string): void {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const session = this.sessions.get(tabId);
    if (!session) return;
    this.sessions.delete(tabId);
    session.sockets?.endAll(reason === 'target_closed' ? 'tab-closed' : 'interrupted', this.now());
    this.finish(session);
    this.deps.onDetached(tabId, reason);
  }

  clearWebSockets(): void {
    for (const session of this.sessions.values()) session.sockets?.clear();
  }

  /** The session is over: unfinished rows become incomplete and its ownership claims are released. */
  private finish(session: TabSession): void {
    this.run(session, session.correlator.closeAll());
    this.releaseClaims(session);
    this.deps.registry.releaseTab('cdp', session.tabId);
  }

  private releaseClaims(session: TabSession): void {
    for (const key of session.correlator.drainReleased()) this.deps.registry.release('cdp', session.tabId, key);
  }

  handleEvent(source: DebuggerSession, method: string, params?: object): void {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const session = this.sessions.get(tabId);
    if (!session) return;
    if (method === 'Target.attachedToTarget') { void this.onAttachedToTarget(session, params as any); return; }
    if (method === 'Target.detachedFromTarget') {
      const id = (params as any)?.sessionId;
      if (typeof id === 'string') {
        session.children.delete(id);
        session.sockets?.endChild(id, this.now());
        // The child is gone: nothing more will be said about its requests, so finalize them now.
        this.run(session, session.correlator.closeSession(id));
        this.releaseClaims(session);
      }
      return;
    }
    if (method.startsWith('Fetch.')) {
      this.deps.onActivity?.(tabId);
      this.deps.onFetchEvent?.(tabId, source.sessionId, method, params);
      return;
    }
    if (!method.startsWith('Network.')) return;
    if (method.startsWith('Network.webSocket')) {
      if (session.sockets && (source.sessionId === undefined || session.children.has(source.sessionId))) {
        session.sockets.handle(source.sessionId, method, (params ?? {}) as Record<string, unknown>, this.now(), this.deps.getSettings());
        this.deps.onActivity?.(tabId);
      }
      return;
    }
    const p = (params ?? {}) as any;
    const requestId = p.requestId;
    if (typeof requestId !== 'string') return;
    const at = this.now();
    const key = `${source.sessionId ?? 'main'}:${requestId}`;
    if (method === 'Network.requestWillBeSent' && !p.redirectResponse) {
      if (!this.deps.registry.claim('cdp', tabId, key, at)) return;
    } else if (this.deps.registry.admit('cdp', tabId, key, at) === 'drop') {
      return;
    }
    this.deps.onActivity?.(tabId);
    const actions = session.correlator.handle({
      ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}), method, params: p,
    });
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this.deps.registry.release('cdp', tabId, key);
    }
    this.run(session, actions);
    if (at - session.lastSweepAt > SWEEP_EVERY_MS) {
      session.lastSweepAt = at;
      this.run(session, session.correlator.sweepStale(STALE_MS));
    }
    this.releaseClaims(session);
  }

  private async onAttachedToTarget(session: TabSession, params: any): Promise<void> {
    const childId = params?.sessionId;
    if (typeof childId !== 'string') return;
    const target = { tabId: session.tabId, sessionId: childId };
    if (!CHILD_TARGET_TYPES.has(params?.targetInfo?.type)) {
      // Not ours to record (see CHILD_TARGET_TYPES): let it run and let go of it.
      if (params?.waitingForDebugger) {
        try { await chrome.debugger.sendCommand(target, 'Runtime.runIfWaitingForDebugger'); } catch { /* ignore */ }
      }
      try {
        await chrome.debugger.sendCommand({ tabId: session.tabId }, 'Target.detachFromTarget', { sessionId: childId });
      } catch { /* already gone */ }
      return;
    }
    session.children.add(childId);
    const settings = this.deps.getSettings();
    try {
      await chrome.debugger.sendCommand(target, 'Network.enable', networkEnableParams(settings));
      await chrome.debugger.sendCommand(target, 'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      if (session.fetch) await chrome.debugger.sendCommand(target, 'Fetch.enable', FETCH_PARAMS);
    } catch { /* best effort: the child may already be gone */ }
    if (params?.waitingForDebugger) {
      try { await chrome.debugger.sendCommand(target, 'Runtime.runIfWaitingForDebugger'); } catch { /* ignore */ }
    }
  }

  /**
   * Arms or disarms the Fetch domain (request interception) on a captured tab and its children. Throws
   * when the tab is not captured in cdp mode: intercept has no debugger session to attach Fetch to.
   * Best-effort per target — a child that vanished mid-call is skipped, not fatal.
   */
  async setFetchEnabled(tabId: number, enabled: boolean): Promise<void> {
    const session = this.sessions.get(tabId);
    if (!session) throw new Error('This tab is not being captured in debugger mode');
    session.fetch = enabled;
    const targets: DebuggerSession[] = [{ tabId },
      ...[...session.children].map(sessionId => ({ tabId, sessionId }))];
    for (const target of targets) {
      try {
        if (enabled) await chrome.debugger.sendCommand(target, 'Fetch.enable', FETCH_PARAMS);
        else await chrome.debugger.sendCommand(target, 'Fetch.disable');
      } catch { /* best effort: the target may be gone */ }
    }
  }

  // ---- actions ----------------------------------------------------------

  private run(session: TabSession, actions: CorrelatorAction[]): void {
    for (const action of actions) {
      switch (action.type) {
        case 'upsert':
          this.deps.sink.upsert(action.exchange);
          break;
        case 'store-body': {
          const at = this.now();
          this.deps.sink.storeBody({
            id: action.bodyId, exchangeId: action.exchangeId, part: action.part, data: action.data,
            size: action.data.length, ...(action.mimeType ? { mimeType: action.mimeType } : {}),
            createdAt: at, lastAccessedAt: at,
          });
          break;
        }
        case 'read-response-body':
        case 'read-request-body':
          void this.readBody(session, action);
          break;
      }
    }
  }

  private async readBody(
    session: TabSession,
    action: Extract<CorrelatorAction, { type: 'read-response-body' | 'read-request-body' }>,
  ): Promise<void> {
    const part = action.type === 'read-response-body' ? 'response' : 'request';
    const result = await this.fetchBody(session, action, part);
    this.run(session, session.correlator.onBodyRead(action.exchangeId, part, result));
  }

  private async fetchBody(
    session: TabSession,
    action: Extract<CorrelatorAction, { type: 'read-response-body' | 'read-request-body' }>,
    part: 'request' | 'response',
  ): Promise<BodyReadResult> {
    const settings = this.deps.getSettings();
    // Reserve what the read can really occupy: the decoded size when the correlator knows it, otherwise the
    // limit (request bodies and cache hits have no size up front). A budget smaller than one maximal base64
    // transfer would refuse every such read, so the reservation is clamped to what the budget can ever grant.
    const wanted = action.type === 'read-response-body' && action.expectedSize > 0
      ? action.expectedSize : settings.maxBodyBytes;
    const estimate = Math.max(1, Math.min(wanted, settings.maxBodyBytes, Math.floor(settings.bodyBudgetBytes / BASE64_OVERHEAD)));
    const release = await this.deps.budget().acquire(estimate, { timeoutMs: BUDGET_TIMEOUT_MS });
    if (!release) return { ok: false, state: 'skipped-budget', reason: 'body read budget exhausted' };
    try {
      if (this.sessions.get(session.tabId) !== session) {
        return { ok: false, state: 'error', reason: 'capture ended before the body was read' };
      }
      const target: DebuggerSession = { tabId: session.tabId };
      if (action.sessionId !== undefined) target.sessionId = action.sessionId;
      const command = part === 'response' ? 'Network.getResponseBody' : 'Network.getRequestPostData';
      const reply = (await chrome.debugger.sendCommand(target, command, { requestId: action.requestId })) as
        { body?: string; postData?: string; base64Encoded?: boolean } | undefined;
      const text = part === 'response' ? reply?.body : reply?.postData;
      if (typeof text !== 'string') return { ok: false, state: 'error', reason: 'empty reply from the debugger' };
      const data = reply?.base64Encoded ? base64Decode(text) : utf8Encode(text);
      const max = this.deps.getSettings().maxBodyBytes;
      if (this.sessions.get(session.tabId) !== session) {
        // Stopped or detached while the reply was on its way: the rows are final, do not store an orphan body.
        return { ok: false, state: 'error', reason: 'capture ended before the body was read' };
      }
      if (data.length > max) {
        return { ok: false, state: 'skipped-too-large', reason: `body is ${data.length} bytes, limit ${max}` };
      }
      const at = this.now();
      const bodyId = `${action.exchangeId}:${part}`;
      const record: BodyRecord = {
        id: bodyId, exchangeId: action.exchangeId, part, data, size: data.length, createdAt: at, lastAccessedAt: at,
      };
      this.deps.sink.storeBody(record);
      return { ok: true, size: data.length, bodyId };
    } catch (error) {
      const message = errorMessage(error);
      if (/No resource with given identifier|No data found for resource|evicted/i.test(message)) {
        return { ok: false, state: 'unavailable-evicted', reason: message };
      }
      return { ok: false, state: 'error', reason: message };
    } finally {
      release();
    }
  }
}

function networkEnableParams(settings: Settings) {
  return {
    maxResourceBufferSize: settings.cdpMaxResourceBufferSize,
    maxTotalBufferSize: settings.cdpMaxTotalBufferSize,
    // Request bodies above the limit are not inlined in requestWillBeSent; they are never read either.
    maxPostDataSize: settings.maxBodyBytes,
  };
}
