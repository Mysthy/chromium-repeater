/**
 * PURE matcher for chrome.webRequest events caused by the Repeater's own fetch. The service worker's fetch has
 * tabId -1 and initiator chrome-extension://<id>. The (method, url) mutex guarantees one in-flight send per key,
 * so an event is attributed to the active watch with the same canonical key AND, once bound, the same Chrome
 * requestId: the first matching onSendHeaders after dispatch binds the watch to its requestId, every later event
 * must carry it, and a second candidate requestId makes the metadata unavailable instead of guessing.
 */
import type { Header } from '../../core/http/types';
import { canonicalMethod, canonicalUrl, requestKey } from './key';

export interface WebRequestHeaderLike { name: string; value?: string; binaryValue?: ArrayLike<number> }
export interface RepeaterWebRequestDetails {
  /** Chrome's identifier of one network request (stable across redirects and all events of that request). */
  requestId: string;
  tabId: number;
  method: string;
  url: string;
  initiator?: string;
  statusCode?: number;
  statusLine?: string;
  redirectUrl?: string;
  requestHeaders?: WebRequestHeaderLike[];
  responseHeaders?: WebRequestHeaderLike[];
  /** Browser event time, which may differ from the worker clock. */
  timeStamp?: number;
}

export interface CapturedWebRequest {
  /** Headers on the wire after Chrome and declarativeNetRequest finished modifying the request. */
  requestHeaders?: Header[];
  status?: number;
  statusText?: string;
  responseHeaders?: Header[];
  redirectLocation?: string;
  /** 'ambiguous': two different requests with the same method and URL were seen; nothing is reported. */
  metadata?: 'ambiguous';
}

export const normalizeUrl = canonicalUrl;

const REQUEST_IDS_PER_KEY = 256;

const MAX_RETIRED_KEYS = 4096;

function rememberId(ids: Set<string>, requestId: string): void {
  ids.add(requestId);
  if (ids.size > REQUEST_IDS_PER_KEY) ids.delete(ids.values().next().value!);
}

function isOwnWorker(details: Pick<RepeaterWebRequestDetails, 'initiator' | 'tabId'>, extensionId: string): boolean {
  return details.tabId === -1 && details.initiator === 'chrome-extension://' + extensionId;
}

/** True only for a request made by this extension's own worker (not a tab) with the watched method and URL. */
export function matchesOwnRequest(
  details: Pick<RepeaterWebRequestDetails, 'initiator' | 'tabId' | 'method' | 'url'>,
  extensionId: string, method: string, url: string,
): boolean {
  return isOwnWorker(details, extensionId)
    && canonicalMethod(details.method) === canonicalMethod(method)
    && canonicalUrl(details.url) === canonicalUrl(url);
}

/** Bytes → Latin-1 string without spreading the array onto the call stack (which overflows past ~64K). */
function latin1(bytes: ArrayLike<number>): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, i, i + 8192) as number[]);
  }
  return out;
}

function toHeaders(list: WebRequestHeaderLike[] | undefined): Header[] | undefined {
  if (!list) return undefined;
  return list.map(h => ({
    name: h.name,
    value: h.value ?? (h.binaryValue ? latin1(h.binaryValue) : ''),
  }));
}

/** "HTTP/1.1 404 Not Found" -> "Not Found" (HTTP/2 lines have no reason phrase). */
export function statusTextFromLine(line: string | undefined): string {
  return /^HTTP\/\S+\s+\d{3}\s*(.*)$/.exec(line ?? '')?.[1]?.trim() ?? '';
}

export class Watch {
  private data: CapturedWebRequest = {};
  private active = true;
  private readonly candidates = new Set<string>();

  constructor(
    readonly method: string, readonly url: string, private readonly onEnd: (watch: Watch) => void,
    private readonly retire: (requestId: string) => void,
  ) {}

  /** @internal The request whose headers are about to be sent: binds on first sight, else must be the bound one. */
  bind(requestId: string, update: (data: CapturedWebRequest) => void): void {
    if (!this.active) return;
    rememberId(this.candidates, requestId);
    if (this.candidates.size === 1) update(this.data);
  }

  /** @internal Later events count only when they belong to the bound request. */
  record(requestId: string, update: (data: CapturedWebRequest) => void): void {
    if (!this.active) return;
    if (!this.candidates.has(requestId)) this.retire(requestId);
    else if (this.candidates.size === 1) update(this.data);
  }

  snapshot(): CapturedWebRequest {
    return this.candidates.size > 1 ? { metadata: 'ambiguous' } : { ...this.data };
  }

  end(): void {
    if (!this.active) return;
    this.active = false;
    for (const id of this.candidates) this.retire(id);
    this.onEnd(this);
  }
}

export class RepeaterCorrelator {
  private readonly watches = new Map<string, Watch>();
  private readonly retired = new Map<string, Set<string>>();

  private retire(key: string, requestId: string): void {
    let ids = this.retired.get(key);
    if (!ids) {
      ids = new Set();
      this.retired.set(key, ids);
      // Bound the outer map too: after a large Intruder run every distinct (method, url) left a key behind.
      if (this.retired.size > MAX_RETIRED_KEYS) this.retired.delete(this.retired.keys().next().value!);
    }
    rememberId(ids, requestId);
  }

  constructor(private readonly extensionId: string) {}

  /**
   * Starts collecting events for one send. Call it IMMEDIATELY before fetch(), after the header rule is installed
   * and the last permission check passed: ids seen before this instant are retired. Throws when the key
   * is already watched (callers hold the mutex).
   */
  begin(method: string, url: string): Watch {
    const key = requestKey(method, url);
    if (this.watches.has(key)) throw new Error('A send for ' + method + ' ' + url + ' is already in flight');
    const watch = new Watch(method, url, w => {
      if (this.watches.get(key) === w) this.watches.delete(key);
    }, id => this.retire(key, id));
    this.watches.set(key, watch);
    return watch;
  }

  private find(details: RepeaterWebRequestDetails): Watch | undefined {
    if (!isOwnWorker(details, this.extensionId)) return undefined;
    const key = requestKey(details.method, details.url);
    if (this.retired.get(key)?.has(details.requestId)) return undefined;
    const watch = this.watches.get(key);
    if (!watch) this.retire(key, details.requestId);
    return watch;
  }

  /** Also the binding event: onSendHeaders is the first event of a request that carries its final headers. */
  onSendHeaders(details: RepeaterWebRequestDetails): void {
    const watch = this.find(details);
    if (!watch) return;
    const headers = toHeaders(details.requestHeaders);
    watch.bind(details.requestId, d => { if (headers) d.requestHeaders = headers; });
  }

  /** Only fields that the event really carries are recorded; a missing field never overwrites what the other event gave. */
  private merge(details: RepeaterWebRequestDetails, d: CapturedWebRequest): void {
    if (details.statusCode !== undefined) d.status = details.statusCode;
    if (details.statusLine !== undefined) d.statusText = statusTextFromLine(details.statusLine);
    const headers = toHeaders(details.responseHeaders);
    // Missing responseHeaders is "unknown" (fetch's headers stay in use); an explicit empty list is a real empty list.
    if (headers) d.responseHeaders = headers;
    if (details.redirectUrl) d.redirectLocation = details.redirectUrl;
  }

  onHeadersReceived(details: RepeaterWebRequestDetails): void {
    this.find(details)?.record(details.requestId, d => this.merge(details, d));
  }

  onBeforeRedirect(details: RepeaterWebRequestDetails): void {
    this.find(details)?.record(details.requestId, d => this.merge(details, d));
  }
}
