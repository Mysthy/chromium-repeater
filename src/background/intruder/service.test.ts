import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DB_NAME, getIntruderAttack, listIntruderResults, openDb } from '../../shared/db';
import type { PortMessage, StartIntruderRequest } from '../../shared/messages';
import type { IntruderAttack } from '../../shared/model';
import type { SendPlan } from '../repeater/plan';
import type { Outcome } from '../repeater/service';
import { IntruderService } from './service';

const broadcast = vi.fn<(m: PortMessage) => void>();
const planSendRequest = vi.fn<(r: unknown) => Promise<SendPlan>>();
const runPlan = vi.fn<() => Promise<{ outcome: Outcome; startedAt: number; endedAt: number }>>();
const repeater = { planSendRequest, runPlan } as unknown as import('../repeater/service').RepeaterService;

let service: IntruderService;

const okPlan: SendPlan = { ok: true, method: 'GET', url: 'https://host.test/', lint: [], fetchHeaders: [], dnrSet: [], dnrRemove: [] };
const completed = (body = 'hello'): { outcome: Outcome; startedAt: number; endedAt: number } => ({
  outcome: {
    status: 'completed',
    response: {
      status: 200, statusText: 'OK', headers: [{ name: 'X', value: '1' }], headersSource: 'fetch',
      setCookie: [], fetchType: 'basic', body: new TextEncoder().encode(body), bodyState: 'captured',
    },
  },
  startedAt: 0, endedAt: 5,
});

const S = '§'; // section sign
const start = (over: Partial<StartIntruderRequest> = {}): StartIntruderRequest => ({
  title: 'T', target: { scheme: 'https', host: 'host.test' }, markedRaw: `GET /?q=${S}x${S} HTTP/1.1\r\nHost: host.test\r\n\r\n`,
  type: 'sniper', sets: [{ spec: { kind: 'list', items: ['a', 'b', 'c'] }, rules: [] }],
  grepMatch: [], grepExtract: [], throttleMs: 0, concurrency: 1, ...over,
});
/** A runPlan mock that parks every send on a promise and hands back the resolvers to release them one by one. */
const manualRunPlan = (): Array<() => void> => {
  const resolvers: Array<() => void> = [];
  runPlan.mockImplementation(() => new Promise(res => { resolvers.push(() => res(completed())); }));
  return resolvers;
};
const list = (items: string[]) => ([{ spec: { kind: 'list' as const, items }, rules: [] }]);
const results = (attackId: string) => listIntruderResults(attackId);

beforeEach(async () => {
  vi.resetAllMocks();
  await deleteDB(DB_NAME);
  planSendRequest.mockResolvedValue(okPlan);
  runPlan.mockResolvedValue(completed());
  service = new IntruderService({ repeater, getSettings: () => ({ searchMaxBytesPerBody: 1024 }), broadcast });
});
afterEach(() => vi.useRealTimers());

describe('IntruderService', () => {
  it('sends each payload once, in order, and completes', async () => {
    const id = await service.start(start());
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(3);
    const rows = await results(id);
    expect(rows.map(r => r.index)).toEqual([0, 1, 2]);
    expect(rows.map(r => r.payloads[0])).toEqual(['a', 'b', 'c']);
    expect(rows.every(r => r.status === 'completed' && r.httpStatus === 200 && r.length === 5)).toBe(true);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.status).toBe('completed');
    expect(attack.done).toBe(3);
    expect(attack.sent).toBe(3);
  });

  it('recursive-grep walks a response-fed chain and records tokens for the Sequencer', async () => {
    const bodies = ['tok=t1', 'tok=t2', 'no more tokens'];
    let i = 0;
    runPlan.mockImplementation(() => Promise.resolve(completed(bodies[i++] ?? 'no more tokens')));
    const id = await service.start(start({
      sets: [{
        spec: { kind: 'recursive-grep', initial: 't0', extract: { id: 'rec', mode: 'regex', pattern: 'tok=(\\w+)', group: 1 }, max: 10 },
        rules: [],
      }],
    }));
    await service.idle();
    // t0 -> response tok=t1 -> t1 -> response tok=t2 -> t2 -> response has no token -> chain ends (3 sends).
    expect(runPlan).toHaveBeenCalledTimes(3);
    const rows = await results(id);
    expect(rows.map(r => r.payloads[0])).toEqual(['t0', 't1', 't2']);
    expect(rows[0].grepExtract?.rec).toBe('t1');
    expect(rows[1].grepExtract?.rec).toBe('t2');
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.status).toBe('completed');
    expect(attack.sent).toBe(3);
    // the recursive rule becomes a grep-extract column, so the Sequencer's "intruder" source can analyze the chain.
    expect(attack.grepExtract.some(r => r.id === 'rec')).toBe(true);
  });

  it('recursive-grep stops at max steps when the chain never ends', async () => {
    let n = 0;
    runPlan.mockImplementation(() => Promise.resolve(completed('tok=t' + (++n))));
    const id = await service.start(start({
      sets: [{
        spec: { kind: 'recursive-grep', initial: 't0', extract: { id: 'rec', mode: 'regex', pattern: 'tok=(\\w+)', group: 1 }, max: 4 },
        rules: [],
      }],
    }));
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(4);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.done).toBe(4);
  });

  it('records a blocked plan and keeps going', async () => {
    planSendRequest.mockResolvedValueOnce({ ok: false, method: '', url: '', lint: [], blockReason: 'nope' });
    const id = await service.start(start());
    await service.idle();
    const rows = await results(id);
    expect(rows[0].status).toBe('blocked');
    expect(rows[0].error).toBe('nope');
    expect(rows.filter(r => r.status === 'completed')).toHaveLength(2);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.status).toBe('completed');
    expect(attack.errors).toBe(1);
    expect(attack.sent).toBe(2);
  });

  it('runs grep rules over the response body', async () => {
    runPlan.mockResolvedValue(completed('token=ABC;'));
    const id = await service.start(start({
      grepMatch: [{ id: 'has', pattern: 'token' }],
      grepExtract: [{ id: 'tok', mode: 'between', start: 'token=', end: ';' }],
      sets: [{ spec: { kind: 'list', items: ['a'] }, rules: [] }],
    }));
    await service.idle();
    const rows = await results(id);
    expect(rows[0].grepMatch).toEqual({ has: true });
    expect(rows[0].grepExtract).toEqual({ tok: 'ABC' });
  });

  it('skips a request dropped by a skip-if rule without sending it', async () => {
    const id = await service.start(start({
      sets: [{ spec: { kind: 'list', items: ['keep', 'drop', 'also'] }, rules: [{ kind: 'skip-if', pattern: 'drop' }] }],
    }));
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(2);
    const rows = await results(id);
    expect(rows.map(r => r.status)).toEqual(['completed', 'skipped', 'completed']);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.skipped).toBe(1);
  });

  it('stops mid-run and sends no more', async () => {
    let release: () => void = () => {};
    runPlan.mockImplementationOnce(() => new Promise(res => { release = () => res(completed()); }));
    const id = await service.start(start());
    await vi.waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));
    service.stop(id);
    release();
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(1);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.status).toBe('stopped');
    expect(attack.done).toBe(1);
  });

  it('pauses and resumes', async () => {
    let release: () => void = () => {};
    runPlan.mockImplementationOnce(() => new Promise(res => { release = () => res(completed()); }));
    const id = await service.start(start());
    await vi.waitFor(() => expect(runPlan).toHaveBeenCalledTimes(1));
    service.pause(id);
    release();
    await vi.waitFor(async () => expect((await getIntruderAttack(id) as IntruderAttack).status).toBe('paused'));
    expect(runPlan).toHaveBeenCalledTimes(1);
    service.resume(id);
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(3);
    expect((await getIntruderAttack(id) as IntruderAttack).status).toBe('completed');
  });

  it('refuses a configuration with no positions', async () => {
    await expect(service.start(start({ markedRaw: 'GET / HTTP/1.1\r\nHost: host.test\r\n\r\n' })))
      .rejects.toThrow(/payload position/);
  });

  it('refuses an attack over the request limit', async () => {
    await expect(service.start(start({ sets: [{ spec: { kind: 'numbers', spec: { from: 1, to: 60000 } }, rules: [] }] })))
      .rejects.toThrow(/limit/);
  });

  it('keeps up to `concurrency` sends in flight and no more', async () => {
    const resolvers = manualRunPlan();
    const id = await service.start(start({ concurrency: 3, sets: list(['a', 'b', 'c', 'd', 'e', 'f']) }));
    // Three workers saturate: exactly three sends launch and wait, the other three items stay queued.
    await vi.waitFor(() => expect(runPlan).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(runPlan).toHaveBeenCalledTimes(3);
    // Let everything finish: resolving the parked sends frees the workers, which pull and send the rest.
    runPlan.mockImplementation(() => Promise.resolve(completed()));
    resolvers.splice(0).forEach(release => release());
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(6);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.status).toBe('completed');
    expect(attack.sent).toBe(6);
    const rows = await results(id);
    expect(rows.map(r => r.payloads[0])).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('pause parks dispatch and resume drains the rest, under concurrency', async () => {
    const resolvers = manualRunPlan();
    const id = await service.start(start({ concurrency: 3, sets: list(['a', 'b', 'c', 'd', 'e', 'f']) }));
    await vi.waitFor(() => expect(runPlan).toHaveBeenCalledTimes(3));
    service.pause(id);
    // Freeing the three in-flight sends: the workers record their results, then park instead of launching more.
    runPlan.mockImplementation(() => Promise.resolve(completed()));
    resolvers.splice(0).forEach(release => release());
    await vi.waitFor(async () => expect((await getIntruderAttack(id) as IntruderAttack).status).toBe('paused'));
    await Promise.resolve();
    expect(runPlan).toHaveBeenCalledTimes(3);
    service.resume(id);
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(6);
    expect((await getIntruderAttack(id) as IntruderAttack).status).toBe('completed');
  });

  it('stop cancels promptly under concurrency and launches no more sends', async () => {
    const resolvers = manualRunPlan();
    const id = await service.start(start({ concurrency: 3, sets: list(['a', 'b', 'c', 'd', 'e', 'f']) }));
    await vi.waitFor(() => expect(runPlan).toHaveBeenCalledTimes(3));
    service.stop(id);
    runPlan.mockImplementation(() => Promise.resolve(completed()));
    resolvers.splice(0).forEach(release => release());
    await service.idle();
    expect(runPlan).toHaveBeenCalledTimes(3);
    const attack = await getIntruderAttack(id) as IntruderAttack;
    expect(attack.status).toBe('stopped');
    expect(attack.done).toBe(3);
  });

  it('defaults a missing concurrency to 5 and clamps it to a safe range', async () => {
    const id1 = await service.start(start({ concurrency: undefined as unknown as number }));
    await service.idle();
    expect((await getIntruderAttack(id1) as IntruderAttack).concurrency).toBe(5);
    const id2 = await service.start(start({ concurrency: 999 }));
    await service.idle();
    expect((await getIntruderAttack(id2) as IntruderAttack).concurrency).toBe(20);
    const id3 = await service.start(start({ concurrency: 0 }));
    await service.idle();
    expect((await getIntruderAttack(id3) as IntruderAttack).concurrency).toBe(1);
  });

  it('recovery marks a left-over running attack as stopped', async () => {
    const db = await openDb();
    const attack: IntruderAttack = {
      id: 'left', createdAt: 1, title: 'T', type: 'sniper', target: { scheme: 'https', host: 'host.test' },
      markedRaw: 'x', sets: [], grepMatch: [], grepExtract: [], throttleMs: 0, concurrency: 1, total: 1, capped: false,
      status: 'running', done: 0, sent: 0, skipped: 0, errors: 0,
    };
    await db.add('intruderAttacks', attack);
    db.close();
    await service.recover(1000);
    const after = await getIntruderAttack('left') as IntruderAttack;
    expect(after.status).toBe('stopped');
    expect(after.error).toMatch(/restarted/);
  });
});
