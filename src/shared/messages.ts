import type { AttackType } from '../core/intruder/attack';
import type { PayloadSetConfig } from '../core/intruder/config';
import type { GrepExtractRule, GrepMatchRule } from '../core/intruder/extract';
import type { ActiveScanStatus, CaptureSource, ExchangeSummary, InterceptedRequest, InterceptTabState,
  IntruderAttackStatus, IntruderResult, RepeaterRunStatus, RepeaterTarget } from './model';
import type { ActiveFinding } from '../core/scanner/active';
import type { HealthResponse, ScanJobRequest, StreamEvent } from '../core/execserver/protocol';
import type { WebSocketMode } from './websocket';
import type { WsFrameKind } from '../core/wsrepeater/frame';
import type { WsRepeaterSession } from './wsrepeater';
import type { CollaboratorPayloadView, CollaboratorState, OobInteraction } from './collaborator';
import { isBase64, isValidPort as isValidRawPort, isValidRawHost } from '../core/rawtransport/protocol';
import type { RawCapability, RawSendOutcome } from './rawtransport';

export const HISTORY_PORT = 'history';
export interface TabCaptureState {
  tabId: number;
  mode: CaptureSource | 'off';
  recordingId?: string;
  since?: number;
  lastError?: string;
  canceledByUser?: boolean;
  webSocketMode?: WebSocketMode;
}
export type PortMessage =
  | { type: 'exchange'; id: string; summary: ExchangeSummary }
  | { type: 'exchanges-removed'; ids: string[] }
  | { type: 'cleared' }
  | { type: 'websocket-changed' }
  | { type: 'wsrepeater-changed' }
  | { type: 'collaborator-changed' }
  | { type: 'capture-state'; tabs: TabCaptureState[] }
  | { type: 'repeater-run'; runId: string; tabId: string; status: RepeaterRunStatus }
  | { type: 'intruder-progress'; attackId: string; status: IntruderAttackStatus;
      done: number; sent: number; skipped: number; errors: number; total: number }
  | { type: 'intruder-result'; attackId: string; result: IntruderResult }
  | { type: 'active-scan-progress'; scanId: string; status: ActiveScanStatus;
      done: number; total: number; sent: number; skipped: number; errors: number }
  | { type: 'active-scan-finding'; scanId: string; finding: ActiveFinding }
  | { type: 'exec-job-event'; jobId: string; event: StreamEvent }
  | { type: 'exec-job-error'; jobId: string; error: string }
  | { type: 'exec-job-closed'; jobId: string; done: boolean }
  | { type: 'intercept-state'; tabs: InterceptTabState[] }
  | { type: 'intercept-paused'; request: InterceptedRequest }
  | { type: 'intercept-resolved'; tabId: number; id: string; action: 'forward' | 'drop' };

type Failure = { ok: false; error: string };
type Route<Request, Result = object> = { request: Request; response: ({ ok: true } & Result) | Failure };
type Empty = Record<never, never>;

/** The base request a UI sends to start a narrow active scan; the SW parses `raw`, derives probes and sends in scope. */
export interface StartActiveScanRequest {
  target: RepeaterTarget;
  /** The raw HTTP/1.1 base request the probes are derived from. */
  raw: string;
  /** Minimum milliseconds between probe launches; clamped to >= 0 by the SW. */
  throttleMs?: number;
}

/** The whole Intruder attack configuration a UI sends to start one. The SW re-parses markedRaw and rebuilds sets. */
export interface StartIntruderRequest {
  title: string;
  target: RepeaterTarget;
  markedRaw: string;
  type: AttackType;
  sets: PayloadSetConfig[];
  grepMatch: GrepMatchRule[];
  grepExtract: GrepExtractRule[];
  throttleMs: number;
  /** Requested worker-pool size; the SW clamps it to a safe range. */
  concurrency: number;
}

export interface RequestMap {
  'capture/start': Route<{ tabId: number; mode?: CaptureSource; webSocketMode?: WebSocketMode }>;
  'capture/stop': Route<{ tabId: number }>;
  'capture/state': Route<Empty, { tabs: TabCaptureState[] }>;
  'history/clear': Route<Empty>;
  'repeater/send': Route<{ tabId: string; raw: string; target: RepeaterTarget }, { runId: string }>;
  'intruder/start': Route<{ attack: StartIntruderRequest }, { attackId: string }>;
  'intruder/pause': Route<{ attackId: string }>;
  'intruder/resume': Route<{ attackId: string }>;
  'intruder/stop': Route<{ attackId: string }>;
  'intruder/delete': Route<{ attackId: string }>;
  'scanner/active-start': Route<{ scan: StartActiveScanRequest }, { scanId: string }>;
  'scanner/active-stop': Route<{ scanId: string }>;
  /** §12 execution server: probe `/health` (optionally overriding URL/token to test the form before saving). */
  'execserver/health': Route<{ url?: string; token?: string }, { health: HealthResponse }>;
  /** §12 execution server: submit a built job; the SW streams its events over the history port. */
  'execserver/run': Route<{ request: ScanJobRequest }, { jobId: string }>;
  /** §12 execution server: cancel a running job (aborts the stream and POSTs /cancel). */
  'execserver/cancel': Route<{ jobId: string }>;
  'intercept/enable': Route<{ tabId: number }>;
  'intercept/disable': Route<{ tabId: number }>;
  'intercept/state': Route<Empty, { tabs: InterceptTabState[]; pending: InterceptedRequest[] }>;
  'intercept/forward': Route<{ tabId: number; id: string; raw?: string }>;
  'intercept/drop': Route<{ tabId: number; id: string }>;
  'intercept/forward-all': Route<{ tabId: number }>;
  /** Response pauses only: read the paused response body on demand and return the full editable raw response. */
  'intercept/response-body': Route<{ tabId: number; id: string }, { raw: string }>;
  'wsrepeater/open': Route<{ url: string }, { sessionId: string }>;
  'wsrepeater/send': Route<{ sessionId: string; kind: WsFrameKind; data: string }>;
  'wsrepeater/close': Route<{ sessionId: string }>;
  'wsrepeater/state': Route<Empty, { sessions: WsRepeaterSession[] }>;
  'collaborator/generate': Route<{ context?: string }, { payload: CollaboratorPayloadView }>;
  'collaborator/poll': Route<Empty, { interactions: OobInteraction[] }>;
  'collaborator/state': Route<Empty, { state: CollaboratorState }>;
  /** §11 raw transport (offline scaffold): probe whether a native host is reachable. */
  'rawtransport/capability': Route<Empty, { capability: RawCapability }>;
  /** §11 raw transport (offline scaffold): attempt a send; `result` carries the honest outcome/unavailable status. */
  'rawtransport/send': Route<RawSendRequestPayload, { result: RawSendOutcome }>;
  'settings/changed': Route<Empty>;
}

/** The UI's raw-transport send request. Request/response byte payloads travel as base64. */
export interface RawSendRequestPayload {
  host: string;
  port: number;
  tls: boolean;
  rawBase64: string;
  timeoutMs?: number;
  http2?: boolean;
  singlePacket?: boolean;
}
export type RuntimeRequest = {
  [K in keyof RequestMap]: { type: K } & RequestMap[K]['request']
}[keyof RequestMap];
function record(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function validTab(id: unknown): boolean {
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0;
}
/**
 * A repeater target host must be a bare hostname or a bracketed IPv6 literal: no userinfo, port, path, query,
 * fragment, backslash, percent-escape, whitespace or control character. Hostnames must survive a URL parse
 * round trip unchanged (so "1.2.3" or "0x7f.1", which URL rewrites into other addresses, are refused).
 */
export function isValidTargetHost(host: unknown): host is string {
  if (typeof host !== 'string' || !host || host.length > 255) return false;
  if (/[\s\x00-\x1f\x7f/@?#\\%]/.test(host)) return false;
  const bracketed = host.startsWith('[');
  if (bracketed ? !/^\[[0-9a-fA-F:.]+\]$/.test(host) : /[:[\]]/.test(host)) return false;
  let url: URL;
  try { url = new URL('https://' + host); } catch { return false; }
  if (url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') return false;
  if (bracketed) return /^\[[0-9a-f:.]+\]$/.test(url.hostname);
  // ASCII names must round-trip exactly; internationalized names are accepted by their punycode form.
  const ascii = !/[^\x00-\x7f]/.test(host);
  return /^(?:[a-z0-9_-]+\.)*[a-z0-9_-]+\.?$/.test(url.hostname) && (!ascii || url.hostname === host.toLowerCase());
}
function validPort(port: unknown): boolean {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}
const ATTACK_TYPES = new Set<AttackType>(['sniper', 'battering-ram', 'pitchfork', 'cluster-bomb']);
/** Shallow structural check of a StartIntruderRequest. The SW rebuilds sets defensively, so set contents are trusted loosely. */
function isStartIntruder(a: unknown): a is StartIntruderRequest {
  if (!record(a)) return false;
  const t = a.target;
  return typeof a.title === 'string'
    && record(t) && (t.scheme === 'http' || t.scheme === 'https') && isValidTargetHost(t.host)
    && (t.port === undefined || validPort(t.port))
    && typeof a.markedRaw === 'string'
    && typeof a.type === 'string' && ATTACK_TYPES.has(a.type as AttackType)
    && Array.isArray(a.sets)
    && Array.isArray(a.grepMatch) && Array.isArray(a.grepExtract)
    && typeof a.throttleMs === 'number' && Number.isFinite(a.throttleMs) && a.throttleMs >= 0
    && typeof a.concurrency === 'number' && Number.isFinite(a.concurrency) && a.concurrency >= 1;
}

/**
 * Loose structural check of a ScanJobRequest the UI built. The execution server is the real trust boundary and
 * re-validates every field (and the per-tool option allow-list) before spawning anything, so this only rejects
 * obviously-malformed messages rather than re-implementing the full protocol validator.
 */
function isScanJobRequestLike(r: unknown): r is ScanJobRequest {
  if (!record(r) || r.v !== 1 || typeof r.tool !== 'string' || !r.tool) return false;
  const t = r.target;
  if (!record(t) || typeof t.method !== 'string' || !t.method || typeof t.url !== 'string' || !t.url || !Array.isArray(t.headers)) {
    return false;
  }
  if (t.body !== undefined && typeof t.body !== 'string') return false;
  if (r.focus !== undefined && !Array.isArray(r.focus)) return false;
  if (r.options !== undefined && !record(r.options)) return false;
  return true;
}

export function isRuntimeRequest(x: unknown): x is RuntimeRequest {
  if (!record(x)) return false;
  switch (x.type) {
    case 'capture/start':
      return validTab(x.tabId) && (x.mode === undefined || x.mode === 'cdp' || x.mode === 'webRequest')
        && (x.webSocketMode === undefined || (x.mode !== 'webRequest'
          && (x.webSocketMode === 'metadata' || x.webSocketMode === 'payload')));
    case 'capture/stop': return validTab(x.tabId);
    case 'capture/state':
    case 'history/clear':
    case 'settings/changed': return true;
    case 'repeater/send': {
      const t = x.target;
      return typeof x.tabId === 'string' && !!x.tabId && typeof x.raw === 'string' && record(t)
        && (t.scheme === 'http' || t.scheme === 'https') && isValidTargetHost(t.host)
        && (t.port === undefined || validPort(t.port));
    }
    case 'intruder/start': return isStartIntruder(x.attack);
    case 'intruder/pause':
    case 'intruder/resume':
    case 'intruder/stop':
    case 'intruder/delete': return typeof x.attackId === 'string' && !!x.attackId;
    case 'scanner/active-start': {
      const s = x.scan;
      return record(s) && typeof s.raw === 'string' && !!s.raw && record(s.target)
        && (s.target.scheme === 'http' || s.target.scheme === 'https') && isValidTargetHost(s.target.host)
        && (s.target.port === undefined || validPort(s.target.port))
        && (s.throttleMs === undefined || (typeof s.throttleMs === 'number' && Number.isFinite(s.throttleMs) && s.throttleMs >= 0));
    }
    case 'scanner/active-stop': return typeof x.scanId === 'string' && !!x.scanId;
    case 'execserver/health':
      return (x.url === undefined || typeof x.url === 'string') && (x.token === undefined || typeof x.token === 'string');
    case 'execserver/run': return isScanJobRequestLike(x.request);
    case 'execserver/cancel': return typeof x.jobId === 'string' && !!x.jobId;
    case 'intercept/enable':
    case 'intercept/disable':
    case 'intercept/forward-all': return validTab(x.tabId);
    case 'intercept/state': return true;
    case 'intercept/response-body': return validTab(x.tabId) && typeof x.id === 'string' && !!x.id;
    case 'intercept/forward':
    case 'intercept/drop': return validTab(x.tabId) && typeof x.id === 'string' && !!x.id
      && (x.type !== 'intercept/forward' || x.raw === undefined || typeof x.raw === 'string');
    case 'wsrepeater/open': return typeof x.url === 'string' && !!x.url;
    case 'wsrepeater/send':
      return typeof x.sessionId === 'string' && !!x.sessionId
        && (x.kind === 'text' || x.kind === 'binary') && typeof x.data === 'string';
    case 'wsrepeater/close': return typeof x.sessionId === 'string' && !!x.sessionId;
    case 'wsrepeater/state': return true;
    case 'collaborator/generate': return x.context === undefined || typeof x.context === 'string';
    case 'collaborator/poll':
    case 'collaborator/state': return true;
    case 'rawtransport/capability': return true;
    case 'rawtransport/send':
      return isValidRawHost(x.host) && isValidRawPort(x.port) && typeof x.tls === 'boolean'
        && isBase64(x.rawBase64) && !!x.rawBase64
        && (x.timeoutMs === undefined || (typeof x.timeoutMs === 'number' && Number.isFinite(x.timeoutMs) && x.timeoutMs > 0))
        && (x.http2 === undefined || typeof x.http2 === 'boolean')
        && (x.singlePacket === undefined || typeof x.singlePacket === 'boolean');
    default: return false;
  }
}
