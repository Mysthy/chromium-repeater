/**
 * Execution-server TRANSPORT (impure edge). The only module that puts bytes on a wire to the companion server:
 * `fetch` for `GET /health`, `POST /jobs` and `POST /jobs/:id/cancel`, plus the `GET /jobs/:id/stream` SSE reader.
 *
 * Everything the client parses goes through the PURE codecs in `src/core/execserver/protocol.ts` (health validator,
 * SSE frame decoder, finding mapper); this file adds only the I/O, the per-job timeout, cancellation, and reconnect:
 *
 *   - Auth / Origin: the bearer token and server URL are passed in (read from settings by the caller, never hard
 *     coded). The browser sets the `Origin: chrome-extension://<id>` header itself — it cannot be set here — and the
 *     server's Origin allow-list must include that id.
 *   - Timeout: an optional overall deadline aborts a job that never finishes.
 *   - Cancel: an external `AbortSignal` stops the stream; the caller also POSTs `/cancel` so the server kills the tool.
 *   - Reconnect: if the stream drops before a `done` event (network blip, service-worker restart), the reader retries
 *     with `Last-Event-ID` set to the highest frame id seen, so the server replays only what was missed.
 */
import {
  decodeSseFrames,
  parseHealthResponse,
  type HealthResponse,
  type ScanJobRequest,
  type SseFrame,
} from '../../core/execserver/protocol';

export interface ExecEndpoint {
  /** Base server URL, e.g. `http://127.0.0.1:8732`. Trailing slash is tolerated. */
  url: string;
  /** Bearer token the server printed at startup; sent in `Authorization`. */
  token: string;
}

/** Injectable I/O + clock so the transport is unit-testable without a live server or real timers. */
export interface ExecClientDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const DEFAULT_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_RECONNECTS = 5;

function resolveFetch(deps?: ExecClientDeps): typeof fetch {
  const f = deps?.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch : undefined);
  if (!f) throw new Error('fetch is not available in this environment');
  return f;
}

/** Strip a trailing slash so `joinPath` never produces a double slash. Empty / blank URL is rejected by the caller. */
export function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function joinPath(base: string, path: string): string {
  return normalizeServerUrl(base) + path;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    const parsed = JSON.parse(text) as { error?: unknown };
    if (parsed && typeof parsed.error === 'string') return parsed.error;
    return text || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** `GET /health` — discovery, no auth. Rejects on a network error, a non-200, or a malformed body. */
export async function fetchHealth(
  endpoint: ExecEndpoint,
  deps?: ExecClientDeps,
  signal?: AbortSignal,
): Promise<HealthResponse> {
  const doFetch = resolveFetch(deps);
  const res = await doFetch(joinPath(endpoint.url, '/health'), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res));
  const parsed = parseHealthResponse(await res.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** `POST /jobs` — submit a validated job request; returns the server-assigned job id. */
export async function submitJob(
  endpoint: ExecEndpoint,
  request: ScanJobRequest,
  deps?: ExecClientDeps,
  signal?: AbortSignal,
): Promise<string> {
  const doFetch = resolveFetch(deps);
  const res = await doFetch(joinPath(endpoint.url, '/jobs'), {
    method: 'POST',
    headers: { ...authHeaders(endpoint.token), 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res));
  const body = (await res.json()) as { id?: unknown };
  if (!body || typeof body.id !== 'string' || body.id.length === 0) {
    throw new Error('server did not return a job id');
  }
  return body.id;
}

/** `POST /jobs/:id/cancel` — ask the server to kill the running tool. Returns whether the server acknowledged it. */
export async function cancelJob(endpoint: ExecEndpoint, jobId: string, deps?: ExecClientDeps): Promise<boolean> {
  const doFetch = resolveFetch(deps);
  try {
    const res = await doFetch(joinPath(endpoint.url, `/jobs/${encodeURIComponent(jobId)}/cancel`), {
      method: 'POST',
      headers: authHeaders(endpoint.token),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { ok?: unknown } | null;
    return !!body && body.ok === true;
  } catch {
    return false;
  }
}

export interface StreamJobOptions {
  /** Called for every decoded frame, in order; `frame.id` (when present) advances the reconnection cursor. */
  onEvent: (frame: SseFrame) => void;
  /** Called once when the stream cannot continue (non-retryable HTTP error, timeout, or reconnects exhausted). */
  onError?: (error: string) => void;
  /** External cancellation. Aborting it ends the stream without an error and without reconnecting. */
  signal?: AbortSignal;
  /** Resume point for `Last-Event-ID` after a drop or a service-worker restart. */
  startId?: number;
  /** Overall per-job deadline in ms; the stream is aborted (as an error) if it is still open after this long. */
  timeoutMs?: number;
  maxReconnects?: number;
  reconnectDelayMs?: number;
  deps?: ExecClientDeps;
}

export interface StreamJobResult {
  /** Highest frame id seen, so a later reconnect can resume from here. */
  lastId: number;
  /** True once a `done` frame arrived; false if the caller aborted or the stream ended without finishing. */
  done: boolean;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    if (ms <= 0) { resolve(); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); resolve(); };
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Open `GET /jobs/:id/stream` and pump decoded `StreamEvent`s to `onEvent` until the job finishes, the caller aborts,
 * or the deadline passes. Survives transient drops by reconnecting with `Last-Event-ID`; a drop after a service-worker
 * restart looks the same, so the caller resumes a recovered job by passing its persisted `startId`.
 */
export async function streamJob(
  endpoint: ExecEndpoint,
  jobId: string,
  options: StreamJobOptions,
): Promise<StreamJobResult> {
  const doFetch = resolveFetch(options.deps);
  const maxReconnects = options.maxReconnects ?? DEFAULT_MAX_RECONNECTS;
  const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const external = options.signal;

  // One controller drives both the overall timeout and the per-attempt fetch; aborting it stops any in-flight read.
  const controller = new AbortController();
  let timedOut = false;
  const abortFromExternal = () => controller.abort();
  external?.addEventListener('abort', abortFromExternal, { once: true });
  const timer = options.timeoutMs && options.timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs)
    : undefined;

  let lastId = options.startId ?? 0;
  let reconnects = 0;
  let done = false;

  const streamPath = joinPath(endpoint.url, `/jobs/${encodeURIComponent(jobId)}/stream`);

  try {
    while (!done) {
      if (external?.aborted) break;
      let res: Response;
      try {
        res = await doFetch(streamPath, {
          method: 'GET',
          headers: {
            ...authHeaders(endpoint.token),
            Accept: 'text/event-stream',
            ...(lastId > 0 ? { 'Last-Event-ID': String(lastId) } : {}),
          },
          signal: controller.signal,
        });
      } catch (err) {
        if (external?.aborted) break;
        if (timedOut) { options.onError?.('timeout'); break; }
        if (reconnects++ >= maxReconnects) { options.onError?.(describe(err)); break; }
        await sleep(reconnectDelayMs, controller.signal);
        continue;
      }

      if (!res.ok) {
        // 4xx is terminal (job gone, auth/origin rejected); only treat 5xx as a transient server hiccup.
        if (res.status < 500 || reconnects++ >= maxReconnects) { options.onError?.(await readErrorMessage(res)); break; }
        await sleep(reconnectDelayMs, controller.signal);
        continue;
      }
      if (!res.body) { options.onError?.('stream has no body'); break; }

      try {
        await pump(res.body, options.onEvent, frame => {
          if (frame.id !== undefined && frame.id > lastId) lastId = frame.id;
          if (frame.event.type === 'done') done = true;
        });
      } catch {
        // A read-time error (abort or network drop) is handled the same as a clean drop below.
        if (external?.aborted) break;
        if (timedOut) { options.onError?.('timeout'); break; }
      }

      if (done) break;
      if (external?.aborted) break;
      if (timedOut) { options.onError?.('timeout'); break; }
      // The server ends the stream only on a `done` frame; any other end is a drop, so reconnect from Last-Event-ID.
      if (reconnects++ >= maxReconnects) { options.onError?.('stream ended before the job finished'); break; }
      await sleep(reconnectDelayMs, controller.signal);
    }
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', abortFromExternal);
  }

  return { lastId, done };
}

/** Read one SSE response body to its end, decoding frames through the pure codec and delivering each in order. */
async function pump(
  body: ReadableStream<Uint8Array>,
  onEvent: (frame: SseFrame) => void,
  onFrame: (frame: SseFrame) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      const { frames, rest } = decodeSseFrames(buffer);
      buffer = rest;
      for (const frame of frames) {
        onFrame(frame);
        onEvent(frame);
      }
    }
    // Flush any buffered tail that formed a final frame without a trailing blank line.
    const flushed = decodeSseFrames(buffer + '\n\n');
    for (const frame of flushed.frames) { onFrame(frame); onEvent(frame); }
  } finally {
    try { reader.releaseLock(); } catch { /* reader already released */ }
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
