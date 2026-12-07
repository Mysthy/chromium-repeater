/**
 * PURE Intruder generation: ties config (markers + payload sets + processing) to the four attack layouts and yields
 * one item per request - the display payloads (raw set values), the processed payloads that go on the wire, and a
 * `skip` flag when a processing `skip-if` rule dropped the request. It reuses attack.ts's `assignments` by running
 * two parallel iterations over identical plans: one with raw set values, one whose values are run through the
 * processing rules (a dropped value becomes a per-run `skipToken` that can never collide with a real payload).
 * No chrome.*, no I/O.
 */
import { assignments, buildRequest, type AttackPlan } from './attack';
import { buildSet, type AttackConfig } from './config';
import type { MarkedRequest } from './markers';
import { syncContentLength } from '../http/content-length';
import { applyRules, type ProcessingRule } from './processing';
import type { PayloadSet } from './payloads';

export interface GeneratedRequest {
  index: number;
  /** Raw set values, in position order, for display (untouched positions keep their baseline). */
  payloads: string[];
  /** The values actually spliced into the template (processing applied); only valid when `skip` is false. */
  processed: string[];
  /** A `skip-if` processing rule dropped one of this request's payloads; it must not be sent. */
  skip: boolean;
}

/** Wraps a set so its values() yields applyRules(value, rules), with a dropped (null) value mapped to `skipToken`. */
function processedSet(set: PayloadSet, rules: readonly ProcessingRule[], skipToken: string): PayloadSet {
  return {
    count: set.count,
    capped: set.capped,
    values: () => (function* () {
      for (const value of set.values()) {
        const processed = applyRules(value, rules);
        yield processed === null ? skipToken : processed;
      }
    })(),
  };
}

function rawPlan(config: AttackConfig): AttackPlan {
  return { type: config.type, marked: config.marked, sets: config.sets.map(s => buildSet(s.spec)) };
}

function processedPlan(config: AttackConfig, skipToken: string): AttackPlan {
  return {
    type: config.type,
    marked: config.marked,
    sets: config.sets.map(s => processedSet(buildSet(s.spec), s.rules, skipToken)),
  };
}

/**
 * Yields one item per request. `skipToken` must be unique for the run (e.g. crypto.randomUUID()) so a processed
 * value can never be mistaken for it. The two iterations share identical counts and order, so zipping is exact.
 */
export function* generate(config: AttackConfig, skipToken: string): Generator<GeneratedRequest> {
  const raw = assignments(rawPlan(config))[Symbol.iterator]();
  const proc = assignments(processedPlan(config, skipToken))[Symbol.iterator]();
  for (;;) {
    const a = raw.next();
    const b = proc.next();
    if (a.done || b.done) return;
    const processed = b.value.payloads;
    yield {
      index: a.value.index,
      payloads: a.value.payloads,
      processed,
      skip: processed.some(p => p === skipToken),
    };
  }
}

/**
 * The raw request for a non-skipped item: the clean template with the processed payloads spliced in. A single
 * Content-Length header is recomputed so a payload of a different length is not refused by the send planner.
 */
export function renderRaw(marked: MarkedRequest, processed: string[]): string {
  return syncContentLength(buildRequest(marked, processed));
}
