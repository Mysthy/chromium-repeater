/**
 * PURE serializable Intruder configuration. A payload set is described by a plain, JSON-safe `PayloadSetSpec`
 * (so an attack survives a round trip through a message and IndexedDB) and `buildSet` turns it back into the lazy
 * `PayloadSet` the engine iterates. The service worker always rebuilds sets from the spec; a client-sent count is
 * never trusted. No chrome.*, no I/O.
 */
import type { MarkedRequest } from './markers';
import type { ProcessingRule } from './processing';
import type { GrepExtractRule } from './extract';
import {
  bruteForceSet, listSet, nullSet, numberSet, textLinesSet,
  type BruteForceSpec, type NumberSpec, type PayloadSet,
} from './payloads';
import type { AttackPlan, AttackType } from './attack';

/**
 * A recursive-grep set has no up-front value list: each request's payload is extracted (by `extract`) from the
 * PREVIOUS response, seeded by `initial`. The pure engine cannot see responses, so for static planning this set
 * behaves as the single value `initial` (count 1); the service worker drives the real feedback chain sequentially
 * (see `recursive.ts` and the Intruder service). `max` bounds the chain length.
 */
export interface RecursiveGrepSpec {
  kind: 'recursive-grep';
  initial: string;
  extract: GrepExtractRule;
  max?: number;
}

export type PayloadSetSpec =
  | { kind: 'list'; items: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'null'; n: number }
  | { kind: 'numbers'; spec: NumberSpec }
  | { kind: 'brute'; spec: BruteForceSpec }
  | RecursiveGrepSpec;

export interface PayloadSetConfig {
  spec: PayloadSetSpec;
  /** Processing rules applied, in order, to every value this set yields; a skip-if drops that request. */
  rules: ProcessingRule[];
}

export interface AttackConfig {
  marked: MarkedRequest;
  type: AttackType;
  sets: PayloadSetConfig[];
}

const EMPTY: PayloadSet = { count: 0, capped: false, values: () => [] };

/** Rebuilds a lazy PayloadSet from its spec. An unrecognized or malformed spec becomes the empty set. */
export function buildSet(spec: PayloadSetSpec | undefined): PayloadSet {
  if (!spec || typeof spec !== 'object') return EMPTY;
  switch (spec.kind) {
    case 'list':
      return Array.isArray(spec.items) ? listSet(spec.items.filter(v => typeof v === 'string')) : EMPTY;
    case 'text':
      return typeof spec.text === 'string' ? textLinesSet(spec.text) : EMPTY;
    case 'null':
      return nullSet(Number(spec.n) || 0);
    case 'numbers':
      return spec.spec && Number.isFinite(spec.spec.from) && Number.isFinite(spec.spec.to) ? numberSet(spec.spec) : EMPTY;
    case 'brute':
      return spec.spec && typeof spec.spec.charset === 'string' ? bruteForceSet(spec.spec) : EMPTY;
    case 'recursive-grep':
      // Static planning sees only the seed; the service worker extends the chain from live responses.
      return typeof spec.initial === 'string' && spec.extract && typeof spec.extract === 'object'
        ? listSet([spec.initial]) : EMPTY;
    default:
      return EMPTY;
  }
}

/** Builds the raw AttackPlan (set values untouched) used for totals and iteration order. */
export function toPlan(config: AttackConfig): AttackPlan {
  return { type: config.type, marked: config.marked, sets: config.sets.map(s => buildSet(s.spec)) };
}
