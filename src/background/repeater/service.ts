/**
 * Repeater BrowserTransport. Sends exactly the request the user typed from the extension's own service worker:
 * fetch() for the request itself, a temporary declarativeNetRequest session rule for the headers fetch refuses to
 * set (Cookie, Origin, Referer, User-Agent, ...), and chrome.webRequest (tabId -1) to learn what Chrome really sent
 * and received. A send is never retried automatically.
 */
import type { Header } from '../../core/http/types';
import type { PortMessage, RequestMap } from '../../shared/messages';
import type { RepeaterRun } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import type { CapturedWebRequest, RepeaterCorrelator, Watch } from './correlate';
import { buildOverrideRule, buildRegexFilter, RuleIdAllocator } from './dnr';
import { KeyedMutex } from './mutex';
import { DEFAULT_MAX_REGEX_LENGTH, planSend, type PlanContext, type SendPlan } from './plan';
import { installRule, removeRule, sweepSessionRules } from './rules';
import { addRun, updateRun } from './store';

const SEND_TIMEOUT_MS = 60_000;
/** How long to wait for webRequest to report a redirect that fetch hid behind an opaque response. */
const WEBREQUEST_GRACE_MS = 500;
const KEEPALIVE_MS = 20_000;
/** Recorded on a run whose temporary header rule could not be removed. */
export const CLEANUP_FAILED = 'DNR rule cleanup failed';
/** Deadline for removing a session rule or sweeping stale rules. */
export const SWEEP_TIMEOUT_MS = 5_000;
/** Cleanup state changing under a send while it is being admitted: after this many rounds the send is refused. */
const ADMISSION_ATTEMPTS = 3;
class SweepTimeout extends Error {
  constructor(message = 'DNR cleanup did not complete') {
    super(message);
    this.name = 'SweepTimeout';
  }
}

export type SendRequest = RequestMap['repeater/send']['request'];
export type OkPlan = Extract<SendPlan, { ok: true }>;
export type Outcome =
  | { status: 'completed'; response: NonNullable<RepeaterRun['response']>; reported?: Header[]; cleanupFailed?: string }
  | { status: 'failed'; error: string; reported?: Header[]; cleanupFailed?: string }
  | { status: 'blocked'; reason: string };

export interface RepeaterServiceDeps {
  correlator: RepeaterCorrelator;
  getSettings: () => Pick<Settings, 'maxBodyBytes'>;
  broadcast: (message: PortMessage) => void;
  mutex?: KeyedMutex;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const describeError = (error: unknown): string =>
  error instanceof Error ? (error.name === 'Error' ? error.message : error.name + ': ' + error.message) : String(error);
const setCookies = (headers: Header[]): string[] =>
  headers.filter(h => h.name.toLowerCase() === 'set-cookie').map(h => h.value);

async function boundedCleanup(
  start: (isActive: () => boolean) => Promise<void>,
  timeoutMessage?: string,
): Promise<void> {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      active = false;
      reject(new SweepTimeout(timeoutMessage));
    }, SWEEP_TIMEOUT_MS);
  });
  try {
    const work = start(() => active);
    void work.catch(() => undefined);
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads at most `max` bytes of the response body; the rest is discarded and reported through `truncated`. */
export async function readBodyLimited(
  body: ReadableStream<Uint8Array>, max: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > max) {
        chunks.push(value.subarray(0, max - total));
        total = max;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, truncated };
}

export class RepeaterService {
  private readonly deps: RepeaterServiceDeps;
  private readonly mutex: KeyedMutex;
  private readonly ruleIds = new RuleIdAllocator();
  private readonly inFlight = new Set<Promise<void>>();
  /** Rule ids installed (or about to be) by sends that are running right now; a sweep never touches them. */
  private readonly liveRules = new Set<number>();
  /** Ids whose removal failed or install timed out: the rule may still be active, so the id stays reserved until a sweep succeeds. */
  private readonly stuckRules = new Set<number>();
  /** Rule installations that timed out and have not settled yet; a sweep cannot confirm cleanup while one is still queued. */
  private readonly pendingInstalls = new Map<number, Promise<void>>();
  /** 'cleanup-required': a stale rule may exist (failed removal or failed boot sweep); sends are blocked until a sweep succeeds. */
  private needsSweep = false;
  private sweepError = '';
  /** The last cleanup did not settle within SWEEP_TIMEOUT_MS (its late result is never trusted). */
  private sweepTimedOut = false;
  private sweeping: Promise<boolean> | undefined;
  private keepAlive: ReturnType<typeof setInterval> | undefined;

  constructor(deps: RepeaterServiceDeps) {
    this.deps = deps;
    this.mutex = deps.mutex ?? new KeyedMutex();
  }

  /**
   * Persists the run, then dispatches in the background. Resolves with the run id as soon as the run row exists
   * (status 'pending', or 'blocked' when it can never be sent). Progress is announced with 'repeater-run' messages.
   */
  async send(request: SendRequest): Promise<string> {
    const plan = await this.plan(request);
    const id = crypto.randomUUID();
    const base = {
      id, tabId: request.tabId, createdAt: Date.now(), method: plan.method, url: plan.url,
      requestRaw: request.raw, lintIssues: plan.lint,
    };
    const { broadcast } = this.deps;
    if (!plan.ok) {
      await addRun({ ...base, status: 'blocked', blockReason: plan.blockReason, endedAt: Date.now() }, broadcast);
      return id;
    }
    // The pending row is durable before anything can reach the network.
    await addRun({ ...base, status: 'pending' }, broadcast);
    const work: Promise<void> = this.execute(id, request.tabId, plan)
      .catch(error => console.error('repeater: send bookkeeping failed', error))
      .finally(() => {
        this.inFlight.delete(work);
        if (!this.inFlight.size) this.stopKeepAlive();
      });
    this.inFlight.add(work);
    this.startKeepAlive();
    return id;
  }

  /** Resolves when every dispatched send has been finalized (tests, shutdown paths). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  /** Boot: remove every session rule left by a previous worker. A failure keeps sends blocked until a retry succeeds. */
  sweepAtBoot(): Promise<void> {
    return this.sweep().then(() => undefined);
  }

  private async plan(request: SendRequest): Promise<SendPlan> {
    const ctx: PlanContext = {
      extensionId: chrome.runtime.id, hasHostPermission: true, maxRegexLength: DEFAULT_MAX_REGEX_LENGTH,
    };
    // First pass: parse and resolve the URL, which the permission and regex checks need.
    const draft = planSend(request.raw, request.target, ctx);
    if (!draft.method) return draft;
    try {
      const origin = new URL(draft.url).origin;
      const hasHostPermission = await chrome.permissions.contains({ origins: [origin + '/*'] });
      const filter = buildRegexFilter(draft.url);
      const regexSupport = filter.length > DEFAULT_MAX_REGEX_LENGTH
        ? undefined
        : await chrome.declarativeNetRequest.isRegexSupported({ regex: filter, isCaseSensitive: true });
      return planSend(request.raw, request.target, { ...ctx, hasHostPermission, ...(regexSupport ? { regexSupport } : {}) });
    } catch (error) {
      return planSend(request.raw, request.target, {
        ...ctx, environmentError: 'Could not verify browser permissions or header-rule support: ' + describeError(error),
      });
    }
  }

  /**
   * Public entry for other transports (Intruder): parse and resolve a raw request into a send plan, without
   * persisting anything. A blocked plan carries its reason; the caller decides how to record it.
   */
  planSendRequest(request: SendRequest): Promise<SendPlan> {
    return this.plan(request);
  }

  /**
   * Runs one send plan through the (method, url) mutex and the DNR gate and returns the outcome - the same path a
   * Repeater send uses, minus the RepeaterRun persistence. Never rejects. The keepalive is the caller's concern.
   */
  async runPlan(plan: OkPlan): Promise<{ outcome: Outcome; startedAt: number; endedAt: number }> {
    const startedAt = Date.now();
    let outcome: Outcome;
    try {
      outcome = await this.mutex.run(plan.method, plan.url, () => this.dispatch(plan));
    } catch (error) {
      outcome = { status: 'failed', error: describeError(error) };
    }
    return { outcome, startedAt, endedAt: Date.now() };
  }

  private async execute(id: string, tabId: string, plan: OkPlan): Promise<void> {
    const { outcome, startedAt, endedAt } = await this.runPlan(plan);
    const { broadcast } = this.deps;
    const cleanupNote = outcome.status !== 'blocked' && outcome.cleanupFailed
      ? CLEANUP_FAILED + ': ' + outcome.cleanupFailed : '';
    try {
      await updateRun(id, run => {
        run.status = outcome.status;
        run.endedAt = endedAt;
        if (outcome.status === 'blocked') {
          run.blockReason = outcome.reason;
          return;
        }
        run.startedAt = startedAt;
        if (outcome.reported) run.reportedRequestHeaders = outcome.reported;
        if (outcome.status === 'completed') run.response = outcome.response;
        const notes = [outcome.status === 'failed' ? outcome.error : '', cleanupNote].filter(Boolean);
        if (notes.length) run.error = notes.join('; ');
      }, broadcast);
    } catch (error) {
      // The request already happened and is never replayed. Record at least the terminal status, without the payload.
      console.error('repeater: storing the run result failed', error);
      const detail = 'Response could not be stored: ' + describeError(error);
      await updateRun(id, run => {
        run.endedAt = endedAt;
        if (outcome.status === 'blocked') {
          run.status = 'blocked';
          run.blockReason = outcome.reason;
          run.error = detail;
          return;
        }
        run.status = outcome.status;
        run.startedAt = startedAt;
        run.error = [outcome.status === 'failed' ? outcome.error : '', detail, cleanupNote].filter(Boolean).join('; ');
      }, broadcast).catch(second => {
        // Nothing durable could be written: the row stays 'pending' (boot recovery fixes it), but a UI that is
        // open right now must not keep showing 'pending' for a request that is over.
        console.error('repeater: the terminal status could not be stored either; announcing failure for run ' + id, second);
        try {
          broadcast({ type: 'repeater-run', runId: id, tabId, status: 'failed' });
        } catch (broadcastError) {
          console.error('repeater: broadcasting the failure of run ' + id + ' failed', broadcastError);
        }
      });
    }
  }

  /**
   * One sweep at a time. Removes every session rule except those of sends that reserved an id (installed or about to
   * be); resolves false when Chrome refuses OR when it does not answer within SWEEP_TIMEOUT_MS. Never rejects, never
   * waits unboundedly: a late answer of a timed-out sweep is ignored and the next caller starts a fresh sweep.
   */
  private sweep(): Promise<boolean> {
    if (this.sweeping) return this.sweeping;
    const covered = [...this.stuckRules];
    const unsettled = covered
      .map(id => this.pendingInstalls.get(id))
      .filter((p): p is Promise<void> => p !== undefined);
    const sweeping: Promise<boolean> = (async () => {
      try {
        await boundedCleanup(async isActive => {
          // If Chrome still has an install queued in DNR, wait for it to settle before removing; otherwise it could apply after removal.
          if (unsettled.length) await Promise.all(unsettled);
          if (!isActive()) return;
          // Force-remove all covered stuck IDs even if getSessionRules() omitted a freshly applied rule.
          await sweepSessionRules(this.liveRules, isActive, covered);
        });
        for (const id of covered) {
          this.stuckRules.delete(id);
          this.ruleIds.release(id);
        }
        this.needsSweep = this.stuckRules.size > 0;
        if (!this.needsSweep) this.sweepTimedOut = false;
        return true;
      } catch (error) {
        this.sweepTimedOut = error instanceof SweepTimeout;
        this.sweepError = describeError(error);
        this.needsSweep = true;
        console.error('repeater: session rule sweep failed', error);
        return false;
      } finally {
        this.sweeping = undefined;
      }
    })();
    this.sweeping = sweeping;
    return sweeping;
  }

  /** Dispatch is open only while no stale rule is suspected and no sweep is running. Read it synchronously. */
  private admissionOpen(): boolean {
    return !this.needsSweep && !this.sweeping;
  }

  private cleanupMessage(): string {
    if (this.sweepTimedOut) {
      return 'DNR cleanup did not complete; send refused. A temporary header override rule may still be active, so '
        + 'nothing was sent. Sends stay blocked until a cleanup is confirmed; send again to retry.';
    }
    if (!this.needsSweep) return 'A header override cleanup is running, so nothing was sent; send again.';
    return 'A temporary header override rule could not be removed (' + this.sweepError + '), so nothing was sent. '
      + 'Sends stay blocked until the cleanup succeeds; send again to retry.';
  }

  /** While a stale header rule may be active nothing is sent; every send retries the (bounded) sweep first. */
  private async cleanupGate(): Promise<string | undefined> {
    if (this.sweeping) await this.sweeping;
    else if (this.needsSweep) await this.sweep();
    return this.needsSweep ? this.cleanupMessage() : undefined;
  }

  /** Why the host permission for `origin` is not available right now, or undefined when it is granted. */
  private async hostAccessDenied(origin: string): Promise<string | undefined> {
    try {
      return await chrome.permissions.contains({ origins: [origin + '/*'] })
        ? undefined : 'Grant host access for ' + origin + ' to send requests there.';
    } catch (error) {
      return 'Could not verify host access for ' + origin + ': ' + describeError(error);
    }
  }

  /**
   * Runs while holding the (method, url) mutex: admits the send, installs the rule, fetches, always tries to remove
   * the rule. Admission = cleanup gate + permission check, then a SYNCHRONOUS re-check of the cleanup state that is
   * immediately followed by the rule id reservation; if a sweep or a cleanup failure slipped in during the awaits the
   * round is repeated. The reserved id is visible to every sweep from that instant on (liveRules).
   */
  private async dispatch(plan: OkPlan): Promise<Outcome> {
    const origin = new URL(plan.url).origin;
    let admitted = false;
    for (let attempt = 0; attempt < ADMISSION_ATTEMPTS && !admitted; attempt++) {
      const gate = await this.cleanupGate();
      if (gate) return { status: 'blocked', reason: gate };
      // The permission may have been revoked while this send waited in the queue.
      const denied = await this.hostAccessDenied(origin);
      if (denied) return { status: 'blocked', reason: denied };
      admitted = this.admissionOpen();
    }
    if (!admitted) {
      return { status: 'blocked', reason: 'The header override cleanup state kept changing, so nothing was sent; send again.' };
    }
    // No await between the admission check above and the reservation below.
    const ruleId = plan.dnrSet.length || plan.dnrRemove.length ? this.ruleIds.acquire() : undefined;
    if (ruleId !== undefined) this.liveRules.add(ruleId);
    let installed = false;
    let timedOutInstall: Promise<void> | undefined;
    const outcome = await this.fireAndCollect(
      plan, origin, ruleId, () => { installed = true; }, work => { timedOutInstall = work; },
    );
    if (ruleId === undefined) return outcome;
    if (timedOutInstall) {
      // Chrome may still apply the timed-out rule later: keep the id reserved, track the queued promise, and close admission until sweep removes it.
      const tracked = timedOutInstall.catch(() => undefined).finally(() => {
        if (this.pendingInstalls.get(ruleId) === tracked) this.pendingInstalls.delete(ruleId);
      });
      this.pendingInstalls.set(ruleId, tracked);
      this.stuckRules.add(ruleId);
      this.needsSweep = true;
      this.sweepError = 'DNR header override installation did not complete';
      this.sweepTimedOut = true;
      this.liveRules.delete(ruleId);
      return outcome;
    }
    if (!installed) {
      this.liveRules.delete(ruleId);
      this.ruleIds.release(ruleId);
      return outcome;
    }
    try {
      await boundedCleanup(isActive => removeRule(ruleId, isActive));
      this.ruleIds.release(ruleId);
      return outcome;
    } catch (error) {
      // The rule may still be active: keep the id reserved and refuse further sends until a sweep succeeds.
      this.stuckRules.add(ruleId);
      this.needsSweep = true;
      this.sweepError = describeError(error);
      this.sweepTimedOut = error instanceof SweepTimeout;
      return outcome.status === 'blocked' ? outcome : { ...outcome, cleanupFailed: this.sweepError };
    } finally {
      this.liveRules.delete(ruleId);
    }
  }

  /** Installs the rule (when needed), re-checks, fetches and collects the result. Never throws. */
  private async fireAndCollect(
    plan: OkPlan, origin: string, ruleId: number | undefined, onInstalled: () => void,
    onInstallTimeout: (installWork: Promise<void>) => void,
  ): Promise<Outcome> {
    if (ruleId !== undefined) {
      const rule = buildOverrideRule({
        id: ruleId, url: plan.url, method: plan.method, set: plan.dnrSet, remove: plan.dnrRemove,
        extensionId: chrome.runtime.id,
      });
      const installWork = installRule(rule);
      try {
        await boundedCleanup(() => installWork, 'DNR header override installation did not complete');
        onInstalled();
      } catch (error) {
        if (error instanceof SweepTimeout) {
          onInstallTimeout(installWork);
          return {
            status: 'blocked',
            reason: 'DNR cleanup did not complete: temporary header override installation timed out, so nothing was sent. '
              + 'Sends stay blocked until cleanup is confirmed; send again to retry.',
          };
        }
        return {
          status: 'blocked',
          reason: 'Chrome rejected the temporary header override rule, so nothing was sent: ' + describeError(error),
        };
      }
      // Installing took time: the permission may be gone now. The caller removes the installed rule.
      const denied = await this.hostAccessDenied(origin);
      if (denied) return { status: 'blocked', reason: denied };
    }
    // From here to fetch() everything is synchronous. A failed removal or a sweep that started meanwhile closes the gate.
    if (!this.admissionOpen()) return { status: 'blocked', reason: this.cleanupMessage() };
    let watch: Watch | undefined;
    try {
      // The binding window opens here, immediately before fetch(): earlier same-key events cannot become this run's metadata.
      const open = this.deps.correlator.begin(plan.method, plan.url);
      watch = open;
      const response = await fetch(plan.url, {
        method: plan.method,
        headers: plan.fetchHeaders,
        ...(plan.body ? { body: plan.body as BodyInit } : {}),
        credentials: 'omit',
        redirect: 'manual',
        cache: 'no-store',
        // No implicit Referer from the extension origin; a typed Referer is applied by the override rule.
        referrer: '',
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      return await this.collect(response, () => open.snapshot());
    } catch (error) {
      const reported = watch?.snapshot().requestHeaders;
      return { status: 'failed', error: describeError(error), ...(reported ? { reported } : {}) };
    } finally {
      watch?.end();
    }
  }

  private async collect(response: Response, snapshot: () => CapturedWebRequest): Promise<Outcome> {
    let captured = snapshot();
    if (captured.metadata === 'ambiguous') {
      console.warn('repeater: another request with the same method and URL was seen; webRequest metadata is not reported');
    }
    if (response.type === 'opaqueredirect') {
      // fetch hides everything about a manual redirect; Chrome's webRequest still reports it. Status/headers
      // (onHeadersReceived) and the target (onBeforeRedirect) are separate events: wait for both, up to the deadline.
      const complete = (c: CapturedWebRequest) => c.metadata === 'ambiguous'
        || (c.status !== undefined && c.redirectLocation !== undefined);
      for (let waited = 0; !complete(captured) && waited < WEBREQUEST_GRACE_MS; waited += 20) {
        await sleep(20);
        captured = snapshot();
      }
      const headers = captured.responseHeaders ?? [];
      const redirectLocation = captured.redirectLocation ?? headers.find(h => h.name.toLowerCase() === 'location')?.value;
      return {
        status: 'completed',
        ...(captured.requestHeaders ? { reported: captured.requestHeaders } : {}),
        response: {
          status: captured.status ?? 0,
          statusText: captured.statusText ?? '',
          headers,
          headersSource: captured.responseHeaders ? 'webRequest' : 'fetch',
          ...(redirectLocation ? { redirectLocation } : {}),
          setCookie: setCookies(headers),
          fetchType: response.type,
          bodyState: 'unavailable-redirect',
        },
      };
    }

    let body: Uint8Array | undefined;
    let truncated = false;
    if (response.body) {
      ({ bytes: body, truncated } = await readBodyLimited(response.body, this.deps.getSettings().maxBodyBytes));
    }
    captured = snapshot();
    const fromChrome = captured.responseHeaders;
    const headers = fromChrome ?? [...response.headers.entries()].map(([name, value]) => ({ name, value }));
    return {
      status: 'completed',
      ...(captured.requestHeaders ? { reported: captured.requestHeaders } : {}),
      response: {
        status: response.status,
        statusText: response.statusText || captured.statusText || '',
        headers,
        headersSource: fromChrome ? 'webRequest' : 'fetch',
        setCookie: setCookies(headers),
        fetchType: response.type,
        ...(body ? { body } : {}),
        bodyState: body ? 'captured' : 'none',
        ...(truncated ? { truncated: true } : {}),
      },
    };
  }

  private startKeepAlive(): void {
    if (this.keepAlive) return;
    // A pending fetch does not count as activity; any extension API call restarts the 30 s idle timer.
    this.keepAlive = setInterval(() => {
      try { void chrome.runtime.getPlatformInfo?.()?.catch?.(() => undefined); } catch { /* ignore */ }
    }, KEEPALIVE_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = undefined;
  }
}
