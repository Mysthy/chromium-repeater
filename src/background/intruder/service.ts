/**
 * Intruder engine (M10). Expands one marked request into many and sends them through the Repeater BrowserTransport
 * ONE AT A TIME with a throttle. It owns no network code: every send goes through RepeaterService.planSendRequest +
 * runPlan, so each request obeys the same lint / plan / DNR / host-permission rules a single Repeater send does.
 * A blocked request is recorded, never silently dropped. Sends are never auto-retried.
 */
import { attackSize } from '../../core/intruder/attack';
import { toPlan } from '../../core/intruder/config';
import { generate, renderRaw } from '../../core/intruder/engine';
import { runGrepExtract, runGrepMatch } from '../../core/intruder/extract';
import { parseMarked, type MarkedRequest } from '../../core/intruder/markers';
import { utf8Decode } from '../../core/bytes';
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
const PERSIST_EVERY = 25;

export interface IntruderServiceDeps {
  repeater: RepeaterService;
  getSettings: () => Pick<Settings, 'searchMaxBytesPerBody'>;
  broadcast: (message: PortMessage) => void;
}

interface Controller {
  attack: IntruderAttack;
  marked: MarkedRequest;
  stopped: boolean;
  paused: boolean;
  resume: (() => void) | null;
}

const describeError = (error: unknown): string =>
  error instanceof Error ? (error.name === 'Error' ? error.message : error.name + ': ' + error.message) : String(error);

export class IntruderService {
  private readonly deps: IntruderServiceDeps;
  private readonly controllers = new Map<string, Controller>();
  private readonly inFlight = new Set<Promise<void>>();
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
      grepExtract: Array.isArray(req.grepExtract) ? req.grepExtract : [],
      throttleMs: Math.max(0, Math.floor(req.throttleMs) || 0),
      total: size.count,
      capped: size.capped,
      status: 'running',
      done: 0,
      sent: 0,
      skipped: 0,
      errors: 0,
      startedAt: now,
    };
    await addAttack(attack);
    this.broadcastProgress(attack);

    const controller: Controller = { attack, marked, stopped: false, paused: false, resume: null };
    this.controllers.set(attack.id, controller);
    const work: Promise<void> = this.run(controller)
      .catch(error => console.error('intruder: attack loop failed', error))
      .finally(() => {
        this.inFlight.delete(work);
        this.controllers.delete(attack.id);
        if (!this.inFlight.size) this.stopKeepAlive();
      });
    this.inFlight.add(work);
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
      c.resume?.();
      c.resume = null;
      void putAttack(c.attack).catch(err => console.error('intruder: persisting resume failed', err));
      this.broadcastProgress(c.attack);
    }
  }

  stop(attackId: string): void {
    const c = this.controllers.get(attackId);
    if (c) {
      c.stopped = true;
      c.paused = false;
      c.resume?.();
      c.resume = null;
    }
  }

  /** Resolves when every running attack loop has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  /** Boot: mark attacks a dead worker left running/paused as stopped, and announce the change. */
  async recover(bootTime: number): Promise<void> {
    const changed = await recoverRunningAttacks(bootTime);
    for (const attack of changed) this.broadcastProgress(attack);
  }

  private async run(controller: Controller): Promise<void> {
    const { attack, marked } = controller;
    const skipToken = '\u0000intruder-skip\u0000' + crypto.randomUUID();
    try {
      for (const item of generate({ marked, type: attack.type, sets: attack.sets }, skipToken)) {
        if (controller.stopped) break;
        if (controller.paused) {
          await new Promise<void>(res => { controller.resume = res; });
          if (controller.stopped) break;
        }
        const result = item.skip
          ? this.skippedResult(attack, item.index, item.payloads)
          : await this.sendOne(attack, item.index, item.payloads, renderRaw(marked, item.processed));
        this.tally(attack, result.status);
        await putResult(result);
        this.deps.broadcast({ type: 'intruder-result', attackId: attack.id, result });
        if (attack.done % PERSIST_EVERY === 0) await putAttack(attack);
        this.broadcastProgress(attack);
        if (!item.skip && attack.throttleMs > 0 && !controller.stopped) {
          await new Promise<void>(res => setTimeout(res, attack.throttleMs));
        }
      }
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
