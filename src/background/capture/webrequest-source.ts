/**
 * chrome.webRequest adapter (metadata only). The listeners are registered once, synchronously, at service
 * worker start (see registerWebRequestListeners); which requests they record is decided here through the
 * CollectorRegistry: only tabs in 'webRequest' mode, and only requests that started under this collector.
 */
import type { CollectorRegistry } from './collector-registry';
import type { WebRequestCorrelator, WebRequestDetails, WebRequestEventName } from './webrequest-correlator';
import type { CaptureSink, CorrelatorAction } from './types';

export interface WebRequestSourceDeps {
  registry: CollectorRegistry;
  correlator: WebRequestCorrelator;
  sink: CaptureSink;
  /** Resolves when the service worker finished its boot work; events wait for it. */
  ready?: () => Promise<unknown>;
  onActivity?: (tabId: number) => void;
}

const STALE_MS = 120_000;
const SWEEP_EVERY_MS = 30_000;

export class WebRequestSource {
  private lastSweepAt = Date.now();
  private readonly deps: WebRequestSourceDeps;

  constructor(deps: WebRequestSourceDeps) {
    this.deps = deps;
  }

  /** Synchronous core, also used by tests. */
  handle(name: WebRequestEventName, details: WebRequestDetails): void {
    const { tabId, requestId } = details;
    if (!Number.isInteger(tabId) || tabId < 0) return;
    const { registry } = this.deps;
    const at = Number.isFinite(details.timeStamp) ? details.timeStamp : Date.now();
    if (name === 'before-request') {
      // A redirect hop continues a request this collector already owns, even if the mode changed meanwhile.
      if (!registry.owns('webRequest', tabId, requestId) && !registry.claim('webRequest', tabId, requestId, at)) return;
    } else if (registry.admit('webRequest', tabId, requestId, at) === 'drop') {
      return;
    }
    this.deps.onActivity?.(tabId);
    this.apply(this.deps.correlator.handle(name, details));
    if (name === 'completed' || name === 'error') registry.release('webRequest', tabId, requestId);
    const now = Date.now();
    if (now - this.lastSweepAt > SWEEP_EVERY_MS) {
      this.lastSweepAt = now;
      this.apply(this.deps.correlator.sweepStale(STALE_MS));
      this.releaseSwept();
    }
  }

  /** Listener entry: waits for boot (settings + recovery) before acting. */
  async dispatch(name: WebRequestEventName, details: WebRequestDetails): Promise<void> {
    if (this.deps.ready) await this.deps.ready();
    this.handle(name, details);
  }

  closeTab(tabId: number): void {
    this.apply(this.deps.correlator.closeTab(tabId));
    this.releaseSwept();
    this.deps.registry.releaseTab('webRequest', tabId);
  }

  /** Requests the correlator gave up on (stale sweep, tab closed) must not keep their ownership claim. */
  private releaseSwept(): void {
    for (const { tabId, requestId } of this.deps.correlator.drainReleased()) {
      this.deps.registry.release('webRequest', tabId, requestId);
    }
  }

  private apply(actions: CorrelatorAction[]): void {
    for (const action of actions) if (action.type === 'upsert') this.deps.sink.upsert(action.exchange);
  }
}

/**
 * MV3 rule: call this synchronously at the top level of the service worker, never after an await.
 * Listeners are non-blocking and only read events.
 */
export function registerWebRequestListeners(source: WebRequestSource): void {
  const filter = { urls: ['<all_urls>'] };
  const wr = chrome.webRequest;
  const wrap = (name: WebRequestEventName) => (details: unknown) => { void source.dispatch(name, details as WebRequestDetails); };
  // The extraInfoSpec unions in @types/chrome differ per event; the runtime values are what Chrome documents.
  const add = (event: { addListener: (...args: any[]) => void }, name: WebRequestEventName, spec?: string[]) =>
    (spec ? event.addListener(wrap(name), filter, spec) : event.addListener(wrap(name), filter));
  add(wr.onBeforeRequest, 'before-request');
  add(wr.onSendHeaders, 'send-headers', ['requestHeaders', 'extraHeaders']);
  add(wr.onHeadersReceived, 'headers-received', ['responseHeaders', 'extraHeaders']);
  add(wr.onBeforeRedirect, 'before-redirect', ['responseHeaders', 'extraHeaders']);
  add(wr.onCompleted, 'completed', ['responseHeaders', 'extraHeaders']);
  add(wr.onErrorOccurred, 'error');
}
