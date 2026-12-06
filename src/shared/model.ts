import type { Header } from '../core/http/types';
import type { LintIssue } from '../core/lint';
import type { PayloadSetConfig } from '../core/intruder/config';
import type { AttackType } from '../core/intruder/attack';
import type { GrepExtractRule, GrepMatchRule } from '../core/intruder/extract';

export type CaptureSource = 'cdp' | 'webRequest';
export type BodyState = 'none' | 'pending' | 'captured' | 'skipped-out-of-scope' | 'skipped-mime'
  | 'skipped-too-large' | 'skipped-budget' | 'unavailable-redirect' | 'unavailable-evicted'
  | 'unavailable-webrequest' | 'unavailable-cache' | 'error' | 'evicted-lru';
export interface BodyInfo {
  state: BodyState;
  reason?: string;
  size?: number;
  bodyId?: string;
  mimeType?: string;
  truncated?: boolean;
}
export type ExchangeFlag = 'ambiguous-collector' | 'redirect' | 'not-modified' | 'from-cache'
  | 'from-service-worker' | 'incomplete' | 'failed' | 'popup' | 'child-target';
type HeaderSource = 'cdp-extra' | 'cdp' | 'webRequest';
export interface CaptureContext {
  frameId?: string | number;
  initiatorOrigin?: string;
  initiatorType?: string;
  cache?: 'disk' | 'prefetch' | 'service-worker' | 'browser';
  startedClock?: 'browser' | 'observer';
}
export interface Exchange {
  id: string;
  kind: 'exchange' | 'capture-gap';
  recordingId: string;
  source: CaptureSource;
  tabId: number;
  sessionId?: string;
  requestId: string;
  redirectHop: number;
  startedAt: number;
  endedAt?: number;
  method: string;
  url: string;
  host: string;
  httpVersion?: string;
  requestHeaders: Header[];
  requestHeadersSource: HeaderSource | 'none';
  status?: number;
  /** Wire status when it differs from `status` (e.g. 304 revalidation shown as 200). */
  wireStatus?: number;
  statusText?: string;
  responseHeaders?: Header[];
  responseHeadersSource?: HeaderSource;
  mimeType?: string;
  resourceType?: string;
  remoteAddress?: string;
  context?: CaptureContext;
  requestBody: BodyInfo;
  responseBody: BodyInfo;
  error?: string;
  flags: ExchangeFlag[];
  inScope: boolean;
  gap?: { reason: string; from: number; to?: number };
  lastAccessedAt: number;
}

export const exchangeId = (recordingId: string, sessionId: string, requestId: string, redirectHop: number) =>
  [recordingId, sessionId, requestId, redirectHop].join(':');
export const webRequestExchangeId = (recordingId: string, requestId: string) => ['wr', recordingId, requestId].join(':');
export const gapExchangeId = (recordingId: string, from: number) => ['gap', recordingId, from].join(':');

export interface ExchangeSummary extends Pick<Exchange,
  'id' | 'kind' | 'startedAt' | 'endedAt' | 'method' | 'url' | 'host' | 'status' | 'mimeType' | 'source' | 'tabId' | 'flags' | 'inScope' | 'error'> {
  recordingId?: string;
  sessionId?: string;
  requestId?: string;
  redirectHop?: number;
  startedClock?: CaptureContext['startedClock'];
  responseSize?: number;
  responseBodyState: BodyState;
  wireStatus?: number;
  gap?: { reason: string; from: number; to?: number };
}
export function toSummary(e: Exchange): ExchangeSummary {
  const { id, kind, startedAt, method, url, host, status, mimeType, source, tabId, flags, inScope, error } = e;
  const summary: ExchangeSummary = { id, kind, startedAt, method, url, host, status, mimeType, source, tabId, flags, inScope, error,
    recordingId: e.recordingId, requestId: e.requestId, redirectHop: e.redirectHop,
    responseSize: e.responseBody.size, responseBodyState: e.responseBody.state };
  if (e.endedAt !== undefined) summary.endedAt = e.endedAt;
  if (e.sessionId !== undefined) summary.sessionId = e.sessionId;
  if (e.context?.startedClock !== undefined) summary.startedClock = e.context.startedClock;
  if (e.wireStatus !== undefined) summary.wireStatus = e.wireStatus;
  if (e.gap !== undefined) summary.gap = e.gap;
  return summary;
}

export interface BodyRecord {
  id: string;
  exchangeId: string;
  part: 'request' | 'response';
  data: Uint8Array;
  size: number;
  mimeType?: string;
  createdAt: number;
  lastAccessedAt: number;
}
export interface Recording {
  id: string;
  tabId: number;
  source: CaptureSource;
  startedAt: number;
  endedAt?: number;
  endReason?: string;
}
export interface RepeaterTarget { scheme: 'http' | 'https'; host: string; port?: number }
export interface RepeaterTab {
  id: string;
  title: string;
  order: number;
  raw: string;
  target: RepeaterTarget;
  sourceExchangeId?: string;
  createdAt: number;
  updatedAt: number;
}
export type RepeaterRunStatus = 'pending' | 'completed' | 'failed' | 'blocked' | 'outcome-unknown';
export interface RepeaterRun {
  id: string;
  tabId: string;
  createdAt: number;
  status: RepeaterRunStatus;
  method: string;
  url: string;
  requestRaw: string;
  lintIssues: LintIssue[];
  blockReason?: string;
  reportedRequestHeaders?: Header[];
  response?: {
    status: number;
    statusText: string;
    headers: Header[];
    headersSource: 'webRequest' | 'fetch';
    redirectLocation?: string;
    setCookie?: string[];
    fetchType?: string;
    body?: Uint8Array;
    bodyState: BodyState;
    truncated?: boolean;
  };
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

/** Lifecycle of a §10B active scan (opt-in, driven by {@link ../background/scanner/active-service}). */
export type ActiveScanStatus = 'running' | 'completed' | 'stopped' | 'failed';

export type IntruderAttackStatus = 'running' | 'paused' | 'completed' | 'stopped' | 'failed';
/** An Intruder attack: one marked request expanded into many, sent through the Repeater transport one at a time. */
export interface IntruderAttack {
  id: string;
  createdAt: number;
  title: string;
  type: AttackType;
  target: RepeaterTarget;
  /** The base request with section-sign (§) position markers; the SW re-parses it, never trusting a client count. */
  markedRaw: string;
  /** Serializable payload sets (spec + processing rules); the SW rebuilds the lazy sets from these. */
  sets: PayloadSetConfig[];
  grepMatch: GrepMatchRule[];
  grepExtract: GrepExtractRule[];
  /** Milliseconds to wait between sends (throttle). With concurrency > 1 this is the minimum interval between launches. */
  throttleMs: number;
  /**
   * How many requests may be in flight at once (worker-pool size). Clamped to a safe range when the attack starts;
   * a missing value on an older persisted row is treated as 1 (sequential). This is N concurrent fetches, not a
   * Burp resource pool with socket control (the browser has none).
   */
  concurrency: number;
  /** Total requests the attack produces (attackSize); `capped` marks that the true size was larger. */
  total: number;
  capped: boolean;
  status: IntruderAttackStatus;
  /** Requests finalized so far (sent + skipped + blocked/failed). */
  done: number;
  sent: number;
  skipped: number;
  errors: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}
export type IntruderResultStatus = 'completed' | 'failed' | 'blocked' | 'skipped';
/** One row of an attack: what was sent at `index` and what came back (metadata + a capped response preview). */
export interface IntruderResult {
  id: string;
  attackId: string;
  index: number;
  payloads: string[];
  status: IntruderResultStatus;
  httpStatus?: number;
  statusText?: string;
  /** Response body length in bytes (before preview truncation). */
  length?: number;
  timeMs?: number;
  grepMatch?: Record<string, boolean>;
  grepExtract?: Record<string, string | null>;
  error?: string;
  preview?: { headers: Header[]; bodyText: string; bodyTruncated: boolean };
}

/** Fixed-width index key so `intruderResults` sorts by send order within an attack. */
export const intruderResultId = (attackId: string, index: number) =>
  attackId + ':' + String(index).padStart(12, '0');

// ---- Intercept (M11 + §1) --------------------------------------------------
// A request OR response paused by the CDP Fetch domain, waiting for the user to forward (optionally edited) or
// drop it. Intercept only runs on tabs captured in debugger (cdp) mode: webRequest capture cannot pause in MV3.
// The `phase` discriminator keeps the UI list uniform: a request pause behaves exactly as before, a response
// pause carries the status and renders an editable raw HTTP response (body fetched lazily, see service.ts).
export interface InterceptedRequest {
  /** The CDP Fetch requestId; unique per paused request. */
  id: string;
  tabId: number;
  resourceType?: string;
  method: string;
  url: string;
  /** Editable raw HTTP/1.1 message rendered from the paused request (phase 'request') or response head (phase 'response'). */
  raw: string;
  pausedAt: number;
  /** Which stage paused: before the request is sent, or before the response reaches the page. */
  phase: 'request' | 'response';
  /** Response pause only: the status code and reason phrase of the paused response. */
  status?: number;
  statusText?: string;
}
/** Whether intercept is currently arming new requests on a recorded tab. */
export interface InterceptTabState {
  tabId: number;
  enabled: boolean;
}
