/**
 * Execution-server driver (§12). Opt-in: nothing runs until a UI asks. It owns the live jobs, forwards every
 * streamed `StreamEvent` to the UI over the history port, and keeps the connection alive across a stream drop or a
 * service-worker restart. The wire I/O itself lives in `client.ts`; this service only resolves the endpoint from
 * settings, tracks jobs, persists the minimal state needed to resume after a worker restart, and broadcasts.
 *
 * Security: the server is loopback-only and token-gated. The URL and token are read from settings on every call
 * (never hard coded); the browser adds the `Origin: chrome-extension://<id>` header the server's allow-list checks.
 */
import { cancelJob, fetchHealth, normalizeServerUrl, streamJob, submitJob, type ExecEndpoint } from './client';
import type { HealthResponse, ScanJobRequest } from '../../core/execserver/protocol';
import type { PortMessage } from '../../shared/messages';
import type { Settings } from '../../shared/settings';

/** Default per-job deadline: a long-running scan may legitimately take minutes; this only bounds a stuck job. */
export const DEFAULT_JOB_TIMEOUT_MS = 15 * 60_000;
const KEEPALIVE_MS = 20_000;
/** chrome.storage.session key holding the jobs to re-attach after a worker restart. */
export const EXEC_SESSION_KEY = 'execserver:running';

export interface ExecServerServiceDeps {
  getSettings: () => Pick<Settings, 'execServer'>;
  broadcast: (message: PortMessage) => void;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  jobTimeoutMs?: number;
}

interface PersistedJob {
  jobId: string;
  endpoint: ExecEndpoint;
  lastId: number;
}

interface LiveJob extends PersistedJob {
  controller: AbortController;
  work: Promise<void>;
}

export class ExecServerService {
  private readonly deps: ExecServerServiceDeps;
  private readonly jobs = new Map<string, LiveJob>();
  private keepAlive: ReturnType<typeof setInterval> | undefined;

  constructor(deps: ExecServerServiceDeps) {
    this.deps = deps;
  }

  /** Resolve the endpoint from settings, or from an explicit override (the settings form's "test connection"). */
  private endpoint(override?: { url?: string; token?: string }): ExecEndpoint {
    const configured = this.deps.getSettings().execServer;
    const url = normalizeServerUrl(override?.url?.trim() || configured.url);
    const token = (override?.token ?? configured.token).trim();
    if (!url) throw new Error('No execution-server URL is configured.');
    if (!token) throw new Error('No execution-server token is configured.');
    return { url, token };
  }

  /** `GET /health`; throws a readable error when unreachable or misconfigured. */
  async health(override?: { url?: string; token?: string }): Promise<HealthResponse> {
    const endpoint = this.endpoint(override);
    return fetchHealth(endpoint, { fetchImpl: this.deps.fetchImpl });
  }

  /** Submit a job and start streaming it. Returns the server job id; throws if the server rejects the submission. */
  async run(request: ScanJobRequest): Promise<string> {
    const endpoint = this.endpoint();
    const jobId = await submitJob(endpoint, request, { fetchImpl: this.deps.fetchImpl });
    this.attach(jobId, endpoint, 0);
    return jobId;
  }

  /** Cancel a running job: abort its stream locally and POST /cancel so the server kills the tool. */
  async cancel(jobId: string): Promise<boolean> {
    const live = this.jobs.get(jobId);
    const endpoint = live?.endpoint ?? this.safeEndpoint();
    live?.controller.abort();
    if (!endpoint) return false;
    return cancelJob(endpoint, jobId, { fetchImpl: this.deps.fetchImpl });
  }

  /** Re-attach to jobs that were streaming when a previous worker died (boot hook). Best-effort; never throws. */
  async recover(): Promise<void> {
    for (const persisted of await this.loadPersisted()) {
      if (this.jobs.has(persisted.jobId)) continue;
      this.attach(persisted.jobId, persisted.endpoint, persisted.lastId);
    }
  }

  /** Resolves once every live job has finished (tests / shutdown). */
  async idle(): Promise<void> {
    while (this.jobs.size) await Promise.all([...this.jobs.values()].map(j => j.work));
  }

  private safeEndpoint(): ExecEndpoint | null {
    try { return this.endpoint(); } catch { return null; }
  }

  /** Start (or resume) streaming one job, wiring its events to the port and its lifecycle to persistence + keepalive. */
  private attach(jobId: string, endpoint: ExecEndpoint, startId: number): void {
    const controller = new AbortController();
    const live: LiveJob = { jobId, endpoint, lastId: startId, controller, work: Promise.resolve() };
    this.jobs.set(jobId, live);
    this.startKeepAlive();
    void this.persist();

    live.work = streamJob(endpoint, jobId, {
      startId,
      signal: controller.signal,
      timeoutMs: this.deps.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
      deps: { fetchImpl: this.deps.fetchImpl },
      onEvent: frame => {
        if (frame.id !== undefined && frame.id > live.lastId) {
          live.lastId = frame.id;
          // Keep the resume cursor fresh for restart recovery, but only on milestone frames (not every log line).
          if (frame.event.type !== 'log') void this.persist();
        }
        this.deps.broadcast({ type: 'exec-job-event', jobId, event: frame.event });
      },
      onError: error => this.deps.broadcast({ type: 'exec-job-error', jobId, error }),
    })
      .then(result => { this.deps.broadcast({ type: 'exec-job-closed', jobId, done: result.done }); })
      .catch(error => {
        this.deps.broadcast({ type: 'exec-job-error', jobId, error: error instanceof Error ? error.message : String(error) });
        this.deps.broadcast({ type: 'exec-job-closed', jobId, done: false });
      })
      .finally(() => {
        this.jobs.delete(jobId);
        void this.persist();
        if (!this.jobs.size) this.stopKeepAlive();
      });
  }

  // --- restart recovery persistence (chrome.storage.session; best-effort) --------------------------------

  private async persist(): Promise<void> {
    const snapshot: PersistedJob[] = [...this.jobs.values()].map(({ jobId, endpoint, lastId }) => ({ jobId, endpoint, lastId }));
    try {
      await chrome.storage?.session?.set({ [EXEC_SESSION_KEY]: snapshot });
    } catch { /* session storage unavailable (e.g. tests): recovery is best-effort */ }
  }

  private async loadPersisted(): Promise<PersistedJob[]> {
    try {
      const stored = await chrome.storage?.session?.get(EXEC_SESSION_KEY);
      const raw = stored?.[EXEC_SESSION_KEY];
      if (!Array.isArray(raw)) return [];
      return raw.filter((j): j is PersistedJob =>
        !!j && typeof j.jobId === 'string' && !!j.endpoint
        && typeof j.endpoint.url === 'string' && typeof j.endpoint.token === 'string'
        && typeof j.lastId === 'number');
    } catch {
      return [];
    }
  }

  private startKeepAlive(): void {
    if (this.keepAlive) return;
    this.keepAlive = setInterval(() => {
      try { void chrome.runtime.getPlatformInfo?.()?.catch?.(() => undefined); } catch { /* ignore */ }
    }, KEEPALIVE_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = undefined;
  }
}
