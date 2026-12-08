/**
 * Execution-server wire protocol — PURE (client side). No chrome.*, DOM, network or Node APIs beyond the global
 * `URL`. These types MIRROR `server/src/protocol.ts`; the server is a standalone package and the extension must
 * never import from it, so the two are kept in sync by hand. Everything here is testable in isolation:
 *
 *   - the request BUILDER turns a captured exchange / `ActiveBaseRequest` + chosen injection points into the exact
 *     `ScanJobRequest` the server validates (reusing `deriveInjectionPoints` from the active scanner for `focus`);
 *   - the SSE FRAME DECODER turns an accumulated `text/event-stream` buffer into `StreamEvent`s (the inverse of the
 *     server's `encodeSseFrame`), leaving any trailing partial frame for the next chunk;
 *   - the FINDING MAPPER normalizes a server `ExecFinding` into the scanner's own `Finding`, so tool results render
 *     in the Scanner panel next to the passive and active findings.
 *
 * The network itself (fetch + reading the stream) lives in the background transport (`src/background/execserver`).
 */
import type { Header } from '../http/types';
import { deriveInjectionPoints, type ActiveBaseRequest, type InjectionPoint } from '../scanner/active';
import type { Finding, Severity } from '../scanner/passive';

// --- Wire types (mirror server/src/protocol.ts) ----------------------------------------------------------

export type ToolId = 'sqlmap' | 'nuclei' | 'ffuf' | (string & {});

export interface ToolDescriptor {
  id: ToolId;
  title: string;
  version?: string;
  /** Which kinds of jobs the tool accepts (drives the UI and request validation). */
  capabilities: ToolCapability[];
}

export type ToolCapability = 'sqli' | 'fuzz' | 'templates';

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

/** Structural description of the target request — the same shape the active scanner's `ActiveBaseRequest` carries. */
export interface ExecTarget {
  method: string;
  /** Absolute http(s) URL, including any query string. */
  url: string;
  headers: { name: string; value: string }[];
  /** Decoded request body, if any. */
  body?: string;
}

/** A single place to aim a tool at: one query-string or urlencoded-body parameter. */
export interface ExecFocus {
  location: 'query' | 'body';
  name: string;
}

export interface ScanJobRequest {
  v: 1;
  tool: ToolId;
  target: ExecTarget;
  /** Where to aim (from the active scanner); empty / omitted means let the tool decide. */
  focus?: ExecFocus[];
  /** Tool-specific knobs — ONLY keys the server allow-lists per tool are accepted. */
  options?: Record<string, string | number | boolean>;
}

export interface ScanJob {
  id: string;
  tool: ToolId;
  state: JobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number;
  error?: string;
}

/** A normalized finding from any tool. */
export interface ExecFinding {
  tool: ToolId;
  ruleId: string;
  severity: Severity;
  title: string;
  param?: string;
  dbms?: string;
  technique?: string;
  evidence?: string;
}

export type StreamEvent =
  | { type: 'status'; state: JobState }
  | { type: 'log'; stream: 'stdout' | 'stderr'; line: string; at: number }
  | { type: 'finding'; finding: ExecFinding }
  | { type: 'done'; state: JobState; exitCode?: number };

/** The `GET /health` body: discovery, no auth (loopback only). */
export interface HealthResponse {
  ok: boolean;
  version: string;
  tools: ToolDescriptor[];
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

// --- Request builder -------------------------------------------------------------------------------------

/** Lowercase a header-name set once for the content-length drop below. */
const RECOMPUTED_HEADERS = new Set(['content-length']);

/** Copy a readonly header list into the plain `{ name, value }[]` the wire shape uses, dropping length headers. */
function toWireHeaders(headers: readonly Header[]): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const h of headers) {
    if (RECOMPUTED_HEADERS.has(h.name.toLowerCase())) continue; // the tool rebuilds Content-Length from the body
    out.push({ name: h.name, value: h.value });
  }
  return out;
}

/** The structural `ExecTarget` for a base request. `url` is passed through unchanged (already absolute http(s)). */
export function execTargetFromBase(base: ActiveBaseRequest): ExecTarget {
  const target: ExecTarget = {
    method: base.method,
    url: base.url,
    headers: toWireHeaders(base.headers),
  };
  if (base.body !== undefined && base.body.length > 0) target.body = base.body;
  return target;
}

/** Drop an injection point's baseline value: the wire `focus` carries only where to aim, never the value. */
export function focusFromPoints(points: readonly InjectionPoint[]): ExecFocus[] {
  return points.map(p => ({ location: p.location, name: p.name }));
}

export interface BuildScanJobRequestInput {
  tool: ToolId;
  base: ActiveBaseRequest;
  /**
   * Which injection points to aim at. When omitted, every point `deriveInjectionPoints` finds in the base request
   * is used; pass an empty array to send no `focus` at all (letting the tool decide where to inject).
   */
  focus?: readonly InjectionPoint[];
  options?: Record<string, string | number | boolean>;
}

/**
 * Build the exact `ScanJobRequest` the server validates, from a captured exchange / `ActiveBaseRequest` and a set of
 * focus points. Reuses `deriveInjectionPoints` so the client never invents an injection point the active scanner
 * would not. Omits `focus` / `options` entirely when empty, matching the server validator's "absent ⇒ undefined".
 */
export function buildScanJobRequest(input: BuildScanJobRequestInput): ScanJobRequest {
  const points = input.focus ?? deriveInjectionPoints(input.base);
  const focus = focusFromPoints(points);
  const request: ScanJobRequest = {
    v: 1,
    tool: input.tool,
    target: execTargetFromBase(input.base),
  };
  if (focus.length > 0) request.focus = focus;
  if (input.options && Object.keys(input.options).length > 0) request.options = { ...input.options };
  return request;
}

// --- SSE frame decoder (inverse of the server's encodeSseFrame) ------------------------------------------

const JOB_STATES: ReadonlySet<string> = new Set<JobState>(['queued', 'running', 'succeeded', 'failed', 'canceled']);
const SEVERITIES: ReadonlySet<string> = new Set<Severity>(['high', 'medium', 'low', 'info']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Structurally validate a decoded `StreamEvent`; a malformed frame is dropped rather than trusted. */
export function isStreamEvent(v: unknown): v is StreamEvent {
  if (!isRecord(v)) return false;
  switch (v.type) {
    case 'status':
      return typeof v.state === 'string' && JOB_STATES.has(v.state);
    case 'log':
      return (v.stream === 'stdout' || v.stream === 'stderr') && typeof v.line === 'string' && typeof v.at === 'number';
    case 'finding':
      return isExecFinding(v.finding);
    case 'done':
      return typeof v.state === 'string' && JOB_STATES.has(v.state)
        && (v.exitCode === undefined || typeof v.exitCode === 'number');
    default:
      return false;
  }
}

/** Structurally validate an `ExecFinding` carried by a `finding` frame or a tool result. */
export function isExecFinding(v: unknown): v is ExecFinding {
  if (!isRecord(v)) return false;
  return typeof v.tool === 'string'
    && typeof v.ruleId === 'string'
    && typeof v.severity === 'string' && SEVERITIES.has(v.severity)
    && typeof v.title === 'string'
    && (v.param === undefined || typeof v.param === 'string')
    && (v.dbms === undefined || typeof v.dbms === 'string')
    && (v.technique === undefined || typeof v.technique === 'string')
    && (v.evidence === undefined || typeof v.evidence === 'string');
}

export interface SseFrame {
  /** The `id:` of the frame, used for `Last-Event-ID` reconnection; absent for comment-only keep-alive frames. */
  id?: number;
  event: StreamEvent;
}

export interface SseDecodeResult {
  frames: SseFrame[];
  /** The trailing bytes that did not yet form a complete frame; feed them back in front of the next chunk. */
  rest: string;
}

/**
 * Decode every COMPLETE SSE frame in `buffer` into `StreamEvent`s, returning the undecoded tail as `rest`. A frame
 * is a block of lines ended by a blank line; the server emits one `id:` line and one `data:` line of JSON per event
 * (plus `: open` / `: ping` comment frames that carry no data and are skipped). Any frame whose data is missing,
 * not JSON, or not a recognized `StreamEvent` is dropped, so a stray or truncated line can never corrupt the stream.
 */
export function decodeSseFrames(buffer: string): SseDecodeResult {
  // Normalize CRLF/CR to LF so frame/line splitting is uniform regardless of how the server or a proxy framed it.
  const normalized = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lastBoundary = normalized.lastIndexOf('\n\n');
  if (lastBoundary === -1) return { frames: [], rest: normalized };

  const complete = normalized.slice(0, lastBoundary);
  const rest = normalized.slice(lastBoundary + 2);
  const frames: SseFrame[] = [];

  for (const block of complete.split('\n\n')) {
    if (block.length === 0) continue;
    let id: number | undefined;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.length === 0 || line.startsWith(':')) continue; // blank or comment line (`: open`, `: ping`)
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      // Per the SSE spec a single leading space after the colon is stripped.
      let rawValue = colon === -1 ? '' : line.slice(colon + 1);
      if (rawValue.startsWith(' ')) rawValue = rawValue.slice(1);
      if (field === 'data') dataLines.push(rawValue);
      else if (field === 'id') {
        const parsed = Number(rawValue);
        if (Number.isSafeInteger(parsed) && parsed >= 0) id = parsed;
      }
    }
    if (dataLines.length === 0) continue; // comment-only keep-alive frame: nothing to decode
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch {
      continue; // a truncated or non-JSON data payload is dropped rather than trusted
    }
    if (!isStreamEvent(parsed)) continue;
    frames.push(id === undefined ? { event: parsed } : { id, event: parsed });
  }

  return { frames, rest };
}

// --- Health parsing --------------------------------------------------------------------------------------

const CAPABILITIES: ReadonlySet<string> = new Set<ToolCapability>(['sqli', 'fuzz', 'templates']);

function isToolDescriptor(v: unknown): v is ToolDescriptor {
  if (!isRecord(v)) return false;
  return typeof v.id === 'string' && v.id.length > 0
    && typeof v.title === 'string'
    && (v.version === undefined || typeof v.version === 'string')
    && Array.isArray(v.capabilities)
    && v.capabilities.every(c => typeof c === 'string' && CAPABILITIES.has(c));
}

/** Validate a decoded `GET /health` body. The tool list drives the UI picker, so a malformed entry is rejected. */
export function parseHealthResponse(raw: unknown): Validated<HealthResponse> {
  if (!isRecord(raw)) return { ok: false, error: 'health response must be a JSON object' };
  if (raw.ok !== true) return { ok: false, error: 'health response is not ok' };
  if (typeof raw.version !== 'string') return { ok: false, error: 'health response is missing a version string' };
  if (!Array.isArray(raw.tools) || !raw.tools.every(isToolDescriptor)) {
    return { ok: false, error: 'health response has a malformed tool list' };
  }
  return { ok: true, value: { ok: true, version: raw.version, tools: raw.tools } };
}

// --- Finding mapper --------------------------------------------------------------------------------------

/**
 * Normalize a server `ExecFinding` into the scanner's own `Finding`. The server tool's stable `ruleId` becomes the
 * finding `marker` (its sub-reason), and the tool-specific coordinates (param / DBMS / technique / evidence) collapse
 * into one short evidence string. The finding is NOT mapped onto the active scanner's `ActiveFinding`, whose `kind`
 * is a fixed probe family that a generic tool result does not belong to; instead the panel renders it with the same
 * `Finding` fields the active list uses, plus the request coordinates from {@link execFindingToRow}.
 */
export function execFindingToFinding(f: ExecFinding): Finding {
  const evidence = [f.param, f.dbms, f.technique, f.evidence].filter((p): p is string => !!p && p.length > 0).join(' · ');
  const finding: Finding = { ruleId: 'exec-finding', severity: f.severity, marker: f.ruleId };
  if (evidence.length > 0) finding.evidence = evidence;
  return finding;
}

/** A finding ready to render in the Scanner panel: the mapped `Finding`, the tool's own title, and where it was aimed. */
export interface ExecFindingRow extends Finding {
  tool: ToolId;
  /** The tool's human-readable title (dynamic server text, shown verbatim rather than localized). */
  title: string;
  method: string;
  url: string;
}

/** Map an `ExecFinding` plus the request it came from into a row the Scanner panel lists next to active findings. */
export function execFindingToRow(f: ExecFinding, where: { method: string; url: string }): ExecFindingRow {
  return { ...execFindingToFinding(f), tool: f.tool, title: f.title, method: where.method, url: where.url };
}
