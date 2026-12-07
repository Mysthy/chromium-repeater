/**
 * Intruder engine (M10). Expands one marked request into many and sends them through the Repeater BrowserTransport
 * with a bounded worker pool: `concurrency` workers pull from one shared `generate()` iterator, so up to K sends are
 * in flight at once. It owns no network code: every send goes through RepeaterService.planSendRequest + runPlan, so
 * each request obeys the same lint / plan / DNR / host-permission rules a single Repeater send does. A blocked
 * request is recorded, never silently dropped. Sends are never auto-retried.
 *
 * Honest limitation: this is N concurrent `fetch`es, NOT a Burp resource pool with socket/connection control — the
 * browser gives an extension no handle on sockets. It is enough to send faster; it is not enough for race conditions
 * that need packet-level timing (see §11, single-packet).
 */
import { attackSize } from '../../core/intruder/attack';
import { toPlan, type RecursiveGrepSpec } from '../../core/intruder/config';
import { generate, renderRaw } from '../../core/intruder/engine';
import { runGrepExtract, runGrepMatch } from '../../core/intruder/extract';
import { applyRules, type ProcessingRule } from '../../core/intruder/processing';
import { clampRecursiveMax, isRecursiveGrepSpec, nextRecursiveToken } from '../../core/intruder/recursive';
import { parseMarked, type MarkedRequest } from '../../core/intruder/markers';
import { utf8Decode } from '../../core/bytes';
import { inScope } from '../../core/scope';
import type { PortMessage, StartIntruderRequest } from '../../shared/messages';
import type { IntruderAttack, IntruderResult, IntruderResultStatus } from '../../shared/model';
import { intruderResultId } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import type { Outcome, SendRequest } from '../repeater/service';
import { RepeaterService } from '../repeater/service';
import { addAttack, putAttack, putResult, recoverRunningAttacks } from './store';

/** A single attack never sends more than this many requests; a larger set is refused before it starts. */
export const MAX_ATTACK_REQUESTS = 50_000;
/** Response preview / grep text is capped at min(settings.searchMaxBytesPerBody, this). */
export const INTRUDER_PREVIEW_CAP = 64 * 1024;
const KEEPALIVE_MS = 20_000;
/** Persist the attack row (counters) at most every this many results; live counts ride on progress messages meanwhile. */
const PERSIST_EVERY = 5;
/** Worker-pool bounds: a safe range for the number of concurrent sends, and the default a new attack uses. */
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 20;
export const DEFAULT_CONCURRENCY = 5;

/** Clamp a requested concurrency into [MIN, MAX]; a missing / non-finite value falls back to `fallback`. */
function clampConcurrency(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, n));
}

export interface IntruderServiceDeps {
  repeater: RepeaterService;
  getSettings: () => Pick<Settings, 'searchMaxBytesPerBody'> & Partial<Pick<Settings, 'scope'>>;
  broadcast: (message: PortMessage) => void;
}

interface Controller {
  attack: IntruderAttack;
  marked: MarkedRequest;
  stopped: boolean;
  paused: boolean;
  /** Resolvers for workers parked while paused; waking drains them all (there may be up to `concurrency` of them). */
  waiters: Array<() => void>;
}

/** Wakes every parked worker (on resume or stop); each re-checks the controller state when it continues. */
function wake(controller: Controller): void {
  for (const resolve of controller.waiters.splice(0)) resolve();
}

const describeError = (error: unknown): string =>
  error instanceof Error ? (error.name === 'Error' ? error.message : error.name + ': ' + error.message) : String(error);

export class IntruderService {
  private readonly deps: IntruderServiceDeps;
  private readonly controllers = new Map<string, Controller>();
  private readonly inFlight = new Set<Promise<void>>();
  /** The loop promise of each running attack, so a delete can wait for exactly that attack. */
  private readonly loops = new Map<string, Promise<void>>();
  private keepAlive: ReturnType<typeof setInterval> | undefined;

  constructor(deps: IntruderServiceDeps) {
    this.deps = deps;
  }

  /** Validates and persists the attack, returns its id, and dispatches the loop in the background. Throws on refusal. */
  async start(req: StartIntruderRequest): Promise<string> {
    const parsed = parseMarked(req.markedRaw);
    if (!parsed.ok) throw new Error(parsed.error);
    const marked = parsed.value;
    if (marked.positions.length === 0) throw new Error('Mark at least one payload position (§) in the request.');
    const sets = Array.isArray(req.sets) ? req.sets : [];
    if (sets.length === 0) throw new Error('Add at least one payload set.');

    const size = attackSize(toPlan({ marked, type: req.type, sets }));
    if (size.count === 0) throw new Error('This configuration produces no requests.');
    if (size.count > MAX_ATTACK_REQUESTS) {
      throw new Error('This attack would send ' + size.count.toLocaleString() + ' requests; the limit is '
        + MAX_ATTACK_REQUESTS.toLocaleString() + '. Narrow the payload set or positions.');
    }

    // Recursive-grep is a sequential feedback chain whose length is unknown up front; bound it by its own max, and
    // make sure its extraction rule is recorded as a grep-extract column so the chain's tokens flow to the Sequencer.
    const firstSpec = sets[0]?.spec;
    const recursive = isRecursiveGrepSpec(firstSpec) ? firstSpec : undefined;
    if (sets.slice(1).some(s => isRecursiveGrepSpec(s?.spec))) {
      throw new Error('Recursive grep can only be used as payload set 1.');
    }
    if (recursive && (sets.length !== 1 || req.type !== 'sniper')) {
      throw new Error('Recursive grep needs a Sniper attack with exactly one payload set.');
    }
    let total = size.count;
    let capped = size.capped;
    let grepExtract = Array.isArray(req.grepExtract) ? req.grepExtract : [];
    if (recursive) {
      total = clampRecursiveMax(recursive.max);
      capped = false;
      if (!grepExtract.some(r => r.id === recursive.extract.id)) grepExtract = [...grepExtract, recursive.extract];
    }

    const now = Date.now();
    const attack: IntruderAttack = {
      id: crypto.randomUUID(),
      createdAt: now,
      title: req.title || 'Intruder attack',
      type: req.type,
      target: req.target,
      markedRaw: req.markedRaw,
      sets,
      grepMatch: Array.isArray(req.grepMatch) ? req.grepMatch : [],
      grepExtract,
      throttleMs: Math.max(0, Math.floor(req.throttleMs) || 0),
      concurrency: clampConcurrency(req.concurrency, DEFAULT_CONCURRENCY),
      total,
      capped,
      status: 'running',
      done: 0,
      sent: 0,
      skipped: 0,
      errors: 0,
      startedAt: now,
    };
    await addAttack(attack);
    this.broadcastProgress(attack);

    const controller: Controller = { attack, marked, stopped: false, paused: false, waiters: [] };
    this.controllers.set(attack.id, controller);
    const work: Promise<void> = this.run(controller)
      .catch(error => console.error('intruder: attack loop failed', error))
      .finally(() => {
        this.inFlight.delete(work);
        this.loops.delete(attack.id);
        this.controllers.delete(attack.id);
        if (!this.inFlight.size) this.stopKeepAlive();
      });
    this.inFlight.add(work);
    this.loops.set(attack.id, work);
    this.startKeepAlive();
    return attack.id;
  }

  pause(attackId: string): void {
    const c = this.controllers.get(attackId);
    if (c && !c.stopped && !c.paused) {
      c.paused = true;
      c.attack.status = 'paused';
      void putAttack(c.attack).catch(err => console.error('intruder: persisting pause failed', err));
      this.broadcastProgress(c.attack);
    }
  }

  resume(attackId: string): void {
    const c = this.controllers.get(attackId);
    if (c && !c.stopped && c.paused) {
      c.paused = false;
      c.attack.status = 'running';
      wake(c);
      void putAttack(c.attack).catch(err => console.error('intruder: persisting resume failed', err));
      this.broadcastProgress(c.attack);
    }
  }

  stop(attackId: string): void {
    const c = this.controllers.get(attackId);
    if (c) {
      c.stopped = true;
      c.paused = false;
      wake(c);
    }
  }

  /** Resolves when every running attack loop has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  /** Resolves when the given attack's loop has finished (or at once if it is not running). */
  async waitFor(attackId: string): Promise<void> {
    await this.loops.get(attackId);
  }

  /** Boot: mark attacks a dead worker left running/paused as stopped, and announce the change. */
  async recover(bootTime: number): Promise<void> {
    const changed = await recoverRunningAttacks(bootTime);
    for (const attack of changed) this.broadcastProgress(attack);
  }

  /**
   * Runs the attack through a bounded worker pool. `concurrency` workers share one `generate()` iterator; because the
   * iterator is pulled synchronously (no await across a `.next()`), every request is dispatched exactly once and in
   * order of pull. `throttleMs` now spaces out DISPATCHES, not completions: it is the minimum interval between two
   * launches (the instant just before the fetch), not between a completion and the next launch — so with K workers
   * the launch rate is capped at 1 per throttleMs regardless of how long each send takes. Skipped items are not
   * throttled (nothing is launched for them), matching the sequential engine.
   */
  private async run(controller: Controller): Promise<void> {
    const { attack, marked } = controller;
    const recursiveSpec = attack.sets[0] && isRecursiveGrepSpec(attack.sets[0].spec) ? attack.sets[0].spec : undefined;
    const skipToken = '\u0000intruder-skip\u0000' + crypto.randomUUID();
    try {
      if (recursiveSpec) {
        await this.runRecursiveChain(controller, recursiveSpec, attack.sets[0].rules);
        attack.status = controller.stopped ? 'stopped' : 'completed';
        return;
      }
      const iter = generate({ marked, type: attack.type, sets: attack.sets }, skipToken)[Symbol.iterator]();
      // Missing / <= 1 (older rows, or an explicit sequential request) runs one at a time, as the engine used to.
      const workers = clampConcurrency(attack.concurrency, MIN_CONCURRENCY);
      // Earliest wall-clock time the next launch may start; reserved synchronously so each worker gets its own slot.
      let nextDispatchAt = 0;
      const throttleGate = async (): Promise<void> => {
        if (attack.throttleMs <= 0 || controller.stopped) return;
        const now = Date.now();
        const at = Math.max(now, nextDispatchAt);
        nextDispatchAt = at + attack.throttleMs; // reserve before any await, so concurrent launches queue in order
        const delay = at - now;
        if (delay > 0) await new Promise<void>(res => setTimeout(res, delay));
      };
      const worker = async (): Promise<void> => {
        for (;;) {
          if (controller.stopped) return;
          if (controller.paused) {
            await new Promise<void>(res => controller.waiters.push(res));
            continue; // re-check stopped / paused after waking
          }
          const next = iter.next(); // synchronous pull: safe to share across workers
          if (next.done) return;
          const item = next.value;
          if (item.skip) {
            await this.record(controller, this.skippedResult(attack, item.index, item.payloads));
            continue;
          }
          await throttleGate();
          if (controller.stopped) return; // a stop during the throttle wait launches nothing more
          const result = await this.sendOne(attack, item.index, item.payloads, renderRaw(marked, item.processed));
          await this.record(controller, result);
        }
      };
      await Promise.all(Array.from({ length: workers }, () => worker()));
      attack.status = controller.stopped ? 'stopped' : 'completed';
    } catch (error) {
      attack.status = 'failed';
      attack.error = describeError(error);
    } finally {
      attack.endedAt = Date.now();
      await putAttack(attack).catch(err => console.error('intruder: storing terminal attack state failed', err));
      this.broadcastProgress(attack);
    }
  }

  /**
   * Recursive-grep: a sequential chain where each request's payload is the token extracted from the PREVIOUS
   * response (recorded in the grep-extract column keyed by the rule id), seeded by `initial`. Every marked position
   * is filled with the current payload (battering-ram style). The chain stops at `max`, when extraction yields no
   * token, on a non-completed send, when a skip-if rule drops the payload, or when the attack is stopped. It honors
   * pause and throttle like the worker pool, but never runs concurrently - each step needs the prior response.
   */
  private async runRecursiveChain(controller: Controller, spec: RecursiveGrepSpec, rules: ProcessingRule[]): Promise<void> {
    const { attack, marked } = controller;
    const max = clampRecursiveMax(spec.max);
    const ruleId = spec.extract.id;
    let payload: string | null = spec.initial;
    let nextDispatchAt = 0;
    let index = 0;
    while (index < max && payload !== null) {
      if (controller.stopped) return;
      if (controller.paused) {
        await new Promise<void>(res => controller.waiters.push(res));
        continue; // re-check stopped / paused / limit after waking
      }
      const current: string = payload;
      const display = marked.positions.map(() => current);
      const processed = applyRules(current, rules);
      if (processed === null) { // a skip-if rule dropped this payload: record it and end the chain
        await this.record(controller, this.skippedResult(attack, index, display));
        return;
      }
      if (attack.throttleMs > 0) {
        const nowMs = Date.now();
        const at = Math.max(nowMs, nextDispatchAt);
        nextDispatchAt = at + attack.throttleMs;
        const delay = at - nowMs;
        if (delay > 0) await new Promise<void>(res => setTimeout(res, delay));
        if (controller.stopped) return;
      }
      const raw = renderRaw(marked, marked.positions.map(() => processed));
      const result = await this.sendOne(attack, index, display, raw);
      await this.record(controller, result);
      index += 1;
      payload = result.status === 'completed' ? nextRecursiveToken(result.grepExtract, ruleId) : null;
    }
  }

  /** Tally one result, persist it (keyed by index), announce it, and periodically checkpoint the attack counters. */
  private async record(controller: Controller, result: IntruderResult): Promise<void> {
    const { attack } = controller;
    this.tally(attack, result.status);
    await putResult(result);
    this.deps.broadcast({ type: 'intruder-result', attackId: attack.id, result });
    if (attack.done % PERSIST_EVERY === 0) await putAttack(attack);
    this.broadcastProgress(attack);
  }

  private skippedResult(attack: IntruderAttack, index: number, payloads: string[]): IntruderResult {
    return { id: intruderResultId(attack.id, index), attackId: attack.id, index, payloads, status: 'skipped' };
  }

  private async sendOne(
    attack: IntruderAttack, index: number, payloads: string[], raw: string,
  ): Promise<IntruderResult> {
    const base = { id: intruderResultId(attack.id, index), attackId: attack.id, index, payloads };
    const request: SendRequest = { tabId: attack.id, raw, target: attack.target };
    let plan;
    try {
      plan = await this.deps.repeater.planSendRequest(request);
    } catch (error) {
      return { ...base, status: 'failed', error: describeError(error) };
    }
    if (!plan.ok) return { ...base, status: 'blocked', error: plan.blockReason };
    const { scope } = this.deps.getSettings();
    if (scope && !inScope(plan.url, scope)) {
      return { ...base, status: 'blocked', error: 'Out of scope: ' + plan.url + ' matches no include rule or is excluded in Settings → Scope.' };
    }

    const { outcome, startedAt, endedAt } = await this.deps.repeater.runPlan(plan);
    const timeMs = endedAt - startedAt;
    return this.fromOutcome(attack, base, outcome, timeMs);
  }

  private fromOutcome(
    attack: IntruderAttack, base: Pick<IntruderResult, 'id' | 'attackId' | 'index' | 'payloads'>,
    outcome: Outcome, timeMs: number,
  ): IntruderResult {
    if (outcome.status === 'blocked') return { ...base, status: 'blocked', timeMs, error: outcome.reason };
    if (outcome.status === 'failed') return { ...base, status: 'failed', timeMs, error: outcome.error };
    const response = outcome.response;
    const cap = Math.min(this.deps.getSettings().searchMaxBytesPerBody, INTRUDER_PREVIEW_CAP);
    const full = response.body ?? new Uint8Array(0);
    const bodyTruncated = full.length > cap;
    const bodyText = utf8Decode(bodyTruncated ? full.subarray(0, cap) : full);
    return {
      ...base,
      status: 'completed',
      httpStatus: response.status,
      statusText: response.statusText,
      length: response.body?.length ?? 0,
      timeMs,
      grepMatch: attack.grepMatch.length ? runGrepMatch(bodyText, attack.grepMatch) : undefined,
      grepExtract: attack.grepExtract.length ? runGrepExtract(bodyText, attack.grepExtract) : undefined,
      preview: { headers: response.headers, bodyText, bodyTruncated },
    };
  }

  private tally(attack: IntruderAttack, status: IntruderResultStatus): void {
    attack.done += 1;
    if (status === 'completed') attack.sent += 1;
    else if (status === 'skipped') attack.skipped += 1;
    else attack.errors += 1;
  }

  private broadcastProgress(attack: IntruderAttack): void {
    this.deps.broadcast({
      type: 'intruder-progress', attackId: attack.id, status: attack.status,
      done: attack.done, sent: attack.sent, skipped: attack.skipped, errors: attack.errors, total: attack.total,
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
