/**
 * PURE attack planning for Intruder. Combines payload positions (markers.ts) with payload sets (payloads.ts) the
 * four Burp ways and yields, lazily, one assignment per request: an array of payload strings, one per position.
 * `buildRequest` splices an assignment into the clean template to produce the raw request the transport sends.
 * No chrome.*, no I/O. Processing rules are applied by the caller to each set's values before planning.
 */
import type { MarkedRequest, Position } from './markers';
import { MAX_SET_COUNT, type PayloadSet } from './payloads';

export type AttackType = 'sniper' | 'battering-ram' | 'pitchfork' | 'cluster-bomb';

export interface AttackPlan {
  type: AttackType;
  marked: MarkedRequest;
  /** Sniper and battering ram use one set; pitchfork and cluster bomb use one set per position. */
  sets: PayloadSet[];
}

export interface Assignment {
  /** 0-based request index within the attack. */
  index: number;
  /** One value per position, in position order (baseline for an untouched position). */
  payloads: string[];
}

export interface AttackSize {
  count: number;
  capped: boolean;
}

/** Exact number of requests the attack produces, clamped to MAX_SET_COUNT (`capped` marks a larger true size). */
export function attackSize(plan: AttackPlan): AttackSize {
  const positions = plan.marked.positions.length;
  const sets = plan.sets;
  if (positions === 0 || sets.length === 0) return { count: 0, capped: false };
  switch (plan.type) {
    case 'battering-ram':
      return clamp(sets[0].count, sets[0].capped);
    case 'sniper':
      return clamp(sets[0].count * positions, sets[0].capped);
    case 'pitchfork': {
      const used = sets.slice(0, positions);
      const count = Math.min(...used.map(s => s.count));
      return clamp(count, used.some(s => s.capped));
    }
    case 'cluster-bomb': {
      const used = sets.slice(0, positions);
      let product = 1;
      let capped = used.some(s => s.capped);
      for (const s of used) {
        product *= s.count;
        if (product > MAX_SET_COUNT) { capped = true; break; }
      }
      return clamp(product, capped);
    }
  }
}

function clamp(count: number, capped: boolean): AttackSize {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return { count: Math.min(n, MAX_SET_COUNT), capped: capped || n > MAX_SET_COUNT };
}

/**
 * Lazily yields one assignment per request. Sniper walks positions one at a time (others keep their baseline);
 * battering ram puts the same payload in every position; pitchfork zips the per-position sets; cluster bomb is
 * their cartesian product (last position varies fastest). Never yields more than attackSize().count assignments.
 */
export function* assignments(plan: AttackPlan): Generator<Assignment> {
  const positions = plan.marked.positions;
  if (positions.length === 0 || plan.sets.length === 0) return;
  const baselines = positions.map(p => p.baseline);
  const limit = attackSize(plan).count;
  let index = 0;

  if (plan.type === 'sniper') {
    for (let pos = 0; pos < positions.length; pos++) {
      for (const payload of plan.sets[0].values()) {
        if (index >= limit) return;
        const payloads = baselines.slice();
        payloads[pos] = payload;
        yield { index: index++, payloads };
      }
    }
    return;
  }
  if (plan.type === 'battering-ram') {
    for (const payload of plan.sets[0].values()) {
      if (index >= limit) return;
      yield { index: index++, payloads: positions.map(() => payload) };
    }
    return;
  }
  if (plan.type === 'pitchfork') {
    const iterators = positions.map((_, i) => (plan.sets[i] ?? plan.sets[plan.sets.length - 1]).values()[Symbol.iterator]());
    for (;;) {
      if (index >= limit) return;
      const payloads = baselines.slice();
      for (let i = 0; i < positions.length; i++) {
        const next = iterators[i].next();
        if (next.done) return;
        payloads[i] = next.value;
      }
      yield { index: index++, payloads };
    }
  }
  // cluster-bomb: odometer over the per-position sets, materializing each set's values once.
  const perPosition = positions.map((_, i) => [...(plan.sets[i] ?? plan.sets[plan.sets.length - 1]).values()]);
  if (perPosition.some(values => values.length === 0)) return;
  const cursors = new Array(positions.length).fill(0);
  for (;;) {
    if (index >= limit) return;
    yield { index: index++, payloads: cursors.map((c, i) => perPosition[i][c]) };
    let pos = positions.length - 1;
    while (pos >= 0) {
      if (++cursors[pos] < perPosition[pos].length) break;
      cursors[pos] = 0;
      pos--;
    }
    if (pos < 0) return;
  }
}

/** Splices an assignment's payloads into the clean template; positions are spliced from last to first so earlier offsets stay valid. */
export function buildRequest(marked: MarkedRequest, payloads: string[]): string {
  let out = marked.template;
  const ordered = marked.positions
    .map((position, i) => ({ position, payload: payloads[i] ?? position.baseline }))
    .sort((a, b) => b.position.start - a.position.start);
  for (const { position, payload } of ordered) {
    out = out.slice(0, position.start) + payload + out.slice(position.end);
  }
  return out;
}

/** Number of payload sets an attack type needs for `positions` positions (UI validation / config). */
export function setsNeeded(type: AttackType, positions: number): number {
  return type === 'sniper' || type === 'battering-ram' ? Math.min(1, positions) : positions;
}

export type { Position };
