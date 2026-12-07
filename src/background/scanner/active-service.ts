/**
 * Active scanner driver (§10B). Opt-in only: a scan runs exclusively when a UI asks for one. It generates a small,
 * capped set of probes from a base request (pure core), sends each one IN SCOPE through the Repeater transport with
 * throttling, feeds every response back to the pure analyzer, and streams findings + progress over port messages.
 * It owns no network code — every send goes through RepeaterService.planSendRequest + runPlan, so each probe obeys
 * the same lint / plan / DNR / host-permission rules a single Repeater send does. Sends are never auto-retried.
 */
import { utf8Decode, utf8Encode } from '../../core/bytes';
import { parseRequest } from '../../core/http/parse';
import { buildRawRequest, serializeRequest } from '../../core/http/serialize';
import { removeHeader } from '../../core/http/headers';
import type { Header } from '../../core/http/types';
import { inScope } from '../../core/scope';
import {
  analyzeProbeResponse, deriveInjectionPoints, generateProbes,
  type ActiveBaseRequest, type ActiveFinding, type Probe, type ProbeResponse,
} from '../../core/scanner/active';
import type { PortMessage, StartActiveScanRequest } from '../../shared/messages';
import type { ActiveScanStatus, RepeaterTarget } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import { RepeaterService } from '../repeater/service';

/** A single scan never sends more than this many probes, however many injection points the base request has. */
export const MAX_PROBES = 200;
/** Default minimum interval between probe launches; the UI may raise it, never lower it below 0. */
export const DEFAULT_THROTTLE_MS = 150;
/** Response body text handed to the analyzer is capped at min(settings.searchMaxBytesPerBody, this). */
export const SCAN_PREVIEW_CAP = 64 * 1024;
const KEEPALIVE_MS = 20_000;

export interface ActiveScanServiceDeps {
  repeater: RepeaterService;
  getSettings: () => Pick<Settings, 'scope' | 'maxBodyBytes' | 'searchMaxBytesPerBody'>;
  broadcast: (message: PortMessage) => void;
}

interface ScanState {
  id: string;
  stopped: boolean;
  total: number;
  done: number;
  sent: number;
  skipped: number;
  errors: number;
  status: ActiveScanStatus;
}

const describeError = (error: unknown): string =>
  error instanceof Error ? (error.name === 'Error' ? error.message : error.name + ': ' + error.message) : String(error);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The absolute origin a RepeaterTarget resolves to, used to turn an origin-form request target into a full URL. */
function targetOrigin(target: RepeaterTarget): string {
  return target.scheme + '://' + target.host + (target.port ? ':' + target.port : '');
}

/** The RepeaterTarget a crafted probe URL is sent to (its own scheme / host / port). */
function targetForUrl(url: URL): RepeaterTarget {
  const scheme = url.protocol === 'https:' ? 'https' : 'http';
  return { scheme, host: url.hostname, ...(url.port ? { port: Number(url.port) } : {}) };
}

export class ActiveScanService {
  private readonly deps: ActiveScanServiceDeps;
  private readonly scans = new Map<string, ScanState>();
  private readonly inFlight = new Set<Promise<void>>();
  private keepAlive: ReturnType<typeof setInterval> | undefined;

  constructor(deps: ActiveScanServiceDeps) {
    this.deps = deps;
  }

  /** Validates the request, generates probes, returns the scan id, and runs the scan in the background. Throws on refusal. */
  start(req: StartActiveScanRequest): string {
    const base = this.toBaseRequest(req);
    const points = deriveInjectionPoints(base);
    if (points.length === 0) {
      throw new Error('No injectable query or urlencoded-body parameters were found in this request.');
    }
    const probes = generateProbes(base, points, { token: crypto.randomUUID(), maxProbes: MAX_PROBES });
    if (probes.length === 0) throw new Error('This request produced no probes.');

    const id = crypto.randomUUID();
    const state: ScanState = {
      id, stopped: false, total: probes.length, done: 0, sent: 0, skipped: 0, errors: 0, status: 'running',
    };
    this.scans.set(id, state);
    this.broadcastProgress(state);

    const throttleMs = Math.max(0, Math.floor(req.throttleMs ?? DEFAULT_THROTTLE_MS) || 0);
    const work: Promise<void> = this.run(state, probes, throttleMs, base)
      .catch(error => console.error('active-scan: scan loop failed', error))
      .finally(() => {
        this.inFlight.delete(work);
        this.scans.delete(id);
        if (!this.inFlight.size) this.stopKeepAlive();
      });
    this.inFlight.add(work);
    this.startKeepAlive();
    return id;
  }

  stop(scanId: string): void {
    const state = this.scans.get(scanId);
    if (state) state.stopped = true;
  }

  /** Resolves when every running scan has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  /** Parses the base raw request against its target into the structural shape the pure core consumes. */
  private toBaseRequest(req: StartActiveScanRequest): ActiveBaseRequest {
    const parsed = parseRequest(req.raw);
    if (!parsed.ok) throw new Error('The base request cannot be parsed: ' + parsed.error);
    const request = parsed.value;
    let url: string;
    try {
      url = request.target.startsWith('/')
        ? new URL(targetOrigin(req.target) + request.target).toString()
        : new URL(request.target).toString();
    } catch {
      throw new Error('The base request target is not a valid URL.');
    }
    const body = request.body.length ? utf8Decode(request.body) : undefined;
    return { method: request.method, url, headers: request.headers, ...(body ? { body } : {}) };
  }

  private async run(state: ScanState, probes: Probe[], throttleMs: number, base?: ActiveBaseRequest): Promise<void> {
    const { scope } = this.deps.getSettings();
    try {
      // error-sqli needs a baseline: a DBMS error string already on the unmodified page is not a finding.
      let baseline: ProbeResponse | undefined;
      if (base && probes.some(p => p.kind === 'error-sqli')) {
        try {
          const baseUrl = new URL(base.url);
          if (inScope(baseUrl, scope)) baseline = (await this.send(state, base, baseUrl)) ?? undefined;
        } catch { /* no baseline: findings are reported as before */ }
      }
      let nextDispatchAt = 0;
      for (const probe of probes) {
        if (state.stopped) break;
        let probeUrl: URL;
        try {
          probeUrl = new URL(probe.request.url);
        } catch {
          this.tally(state, 'error');
          continue;
        }
        // Active scanning MUST stay in scope: a probe outside it is never sent.
        if (!inScope(probeUrl, scope)) {
          this.tally(state, 'skipped');
          continue;
        }
        if (throttleMs > 0) {
          const now = Date.now();
          const at = Math.max(now, nextDispatchAt);
          nextDispatchAt = at + throttleMs;
          if (at > now) await sleep(at - now);
          if (state.stopped) break;
        }
        await this.sendProbe(state, probe, probeUrl, baseline);
      }
      state.status = state.stopped ? 'stopped' : 'completed';
    } catch (error) {
      state.status = 'failed';
      console.error('active-scan: unexpected failure', error);
    } finally {
      this.broadcastProgress(state);
    }
  }

  /** Sends one request through the Repeater path; the response, or null when it was blocked or failed. */
  private async send(state: ScanState, req: ActiveBaseRequest, url: URL): Promise<ProbeResponse | null> {
    const headers = removeHeader([...req.headers], 'content-length');
    const raw = utf8Decode(serializeRequest(buildRawRequest({
      method: req.method, url, headers,
      body: req.body ? utf8Encode(req.body) : new Uint8Array(0),
    })));
    const plan = await this.deps.repeater.planSendRequest({ tabId: 'active-scan:' + state.id, raw, target: targetForUrl(url) });
    if (!plan.ok) return null;
    const { outcome } = await this.deps.repeater.runPlan(plan);
    if (outcome.status !== 'completed') return null;
    return this.toProbeResponse(outcome.response.status, outcome.response.headers, outcome.response.body);
  }

  private async sendProbe(state: ScanState, probe: Probe, probeUrl: URL, baseline?: ProbeResponse): Promise<void> {
    const headers = removeHeader([...probe.request.headers], 'content-length');
    const raw = utf8Decode(serializeRequest(buildRawRequest({
      method: probe.request.method, url: probeUrl, headers,
      body: probe.request.body ? utf8Encode(probe.request.body) : new Uint8Array(0),
    })));
    const request = { tabId: 'active-scan:' + state.id, raw, target: targetForUrl(probeUrl) };

    let plan;
    try {
      plan = await this.deps.repeater.planSendRequest(request);
    } catch (error) {
      this.tally(state, 'error');
      console.error('active-scan: planning a probe failed', describeError(error));
      return;
    }
    if (!plan.ok) {
      this.tally(state, 'error');
      return;
    }
    const { outcome } = await this.deps.repeater.runPlan(plan);
    if (outcome.status !== 'completed') {
      this.tally(state, 'error');
      return;
    }
    this.tally(state, 'sent');
    const response = this.toProbeResponse(outcome.response.status, outcome.response.headers, outcome.response.body);
    for (const finding of analyzeProbeResponse(probe, response, baseline)) {
      const active: ActiveFinding = { ...finding, kind: probe.kind, method: probe.request.method, url: probe.request.url };
      this.deps.broadcast({ type: 'active-scan-finding', scanId: state.id, finding: active });
    }
  }

  private toProbeResponse(status: number, headers: Header[], rawBody: Uint8Array | undefined): ProbeResponse {
    const cap = Math.min(this.deps.getSettings().searchMaxBytesPerBody, SCAN_PREVIEW_CAP);
    const full = rawBody ?? new Uint8Array(0);
    const body = utf8Decode(full.length > cap ? full.subarray(0, cap) : full);
    return { status, headers, body };
  }

  private tally(state: ScanState, kind: 'sent' | 'skipped' | 'error'): void {
    state.done += 1;
    if (kind === 'sent') state.sent += 1;
    else if (kind === 'skipped') state.skipped += 1;
    else state.errors += 1;
    this.broadcastProgress(state);
  }

  private broadcastProgress(state: ScanState): void {
    this.deps.broadcast({
      type: 'active-scan-progress', scanId: state.id, status: state.status,
      done: state.done, total: state.total, sent: state.sent, skipped: state.skipped, errors: state.errors,
    });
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
