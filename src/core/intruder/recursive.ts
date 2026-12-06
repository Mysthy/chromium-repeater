/**
 * PURE helpers for the recursive-grep payload source. A recursive-grep attack is a feedback chain: the payload for
 * request N+1 is a value extracted (by a grep-extract rule) from request N's response, seeded by `initial`. The
 * extraction reuses the existing grep-extract machinery (extract.ts), so a recursive attack records its extracted
 * tokens in the ordinary grep-extract column - which means the Sequencer can analyze the chain with no extra wiring.
 * The actual sending/response feedback lives in the background Intruder service; this module only holds the pure
 * bits: spec guards, bounds, and reading the next token out of a recorded grep-extract map. No chrome.*, no I/O.
 */
import type { PayloadSetSpec, RecursiveGrepSpec } from './config';

/** Default and hard-cap chain lengths; a recursive attack never sends more than MAX_RECURSIVE_STEPS requests. */
export const DEFAULT_RECURSIVE_MAX = 100;
export const MAX_RECURSIVE_STEPS = 10_000;

/** True when a spec is a (well-formed) recursive-grep source. */
export function isRecursiveGrepSpec(spec: PayloadSetSpec | undefined): spec is RecursiveGrepSpec {
  return !!spec && spec.kind === 'recursive-grep'
    && typeof spec.initial === 'string'
    && !!spec.extract && typeof spec.extract === 'object' && typeof spec.extract.id === 'string';
}

/** Clamp a requested chain length into [1, MAX_RECURSIVE_STEPS]; a missing / non-finite value uses the default. */
export function clampRecursiveMax(max: number | undefined): number {
  const n = Math.floor(Number(max));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RECURSIVE_MAX;
  return Math.min(MAX_RECURSIVE_STEPS, n);
}

/**
 * The next payload for the chain, read from a result's recorded grep-extract map (keyed by the recursive rule id).
 * An empty, missing, or null value ends the chain (returns null).
 */
export function nextRecursiveToken(
  grepExtract: Record<string, string | null> | undefined,
  ruleId: string,
): string | null {
  const value = grepExtract?.[ruleId];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The ordered tokens a finished recursive chain produced (the per-request payload), for display / Sequencer feed. */
export function recursiveTokens(payloadsPerResult: readonly (readonly string[])[]): string[] {
  return payloadsPerResult
    .map(payloads => payloads[0])
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
}
