/**
 * PURE payload-set generators for Intruder. A set exposes an exact `count` (so the engine can show totals and cap
 * an attack before it starts) and a lazy `values()` iterable (so a large set never materializes in memory). No
 * chrome.*, no I/O. Processing rules live in processing.ts and are applied by the caller, not here.
 */

/** Hard ceiling so a misconfigured brute-force set can never produce an unbounded or non-finite count. */
export const MAX_SET_COUNT = 100_000_000;

export interface PayloadSet {
  /** Exact number of payloads, clamped to MAX_SET_COUNT. `capped` marks that the true size was larger. */
  count: number;
  capped: boolean;
  values(): Iterable<string>;
}

/** A fixed list of strings, in order. */
export function listSet(items: readonly string[]): PayloadSet {
  const values = items.slice();
  return { count: Math.min(values.length, MAX_SET_COUNT), capped: values.length > MAX_SET_COUNT, values: () => values };
}

/** One payload per non-empty line of `text` (blank lines dropped, surrounding CR removed). */
export function textLinesSet(text: string): PayloadSet {
  return listSet(text.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.length > 0));
}

/** `n` copies of the empty string: repeats the base request unchanged (brute-forcing timing, race, etc.). */
export function nullSet(n: number): PayloadSet {
  const count = clampCount(n);
  return {
    count, capped: n > MAX_SET_COUNT,
    values: () => (function* () { for (let i = 0; i < count; i++) yield ''; })(),
  };
}

export interface NumberSpec {
  from: number;
  to: number;
  step?: number;
  format?: 'decimal' | 'hex';
  /** Zero-pad the formatted digits to at least this width. */
  minWidth?: number;
}
/** Zero-padding width cap: an untrusted minWidth must not allocate huge strings per payload. */
export const MAX_MIN_WIDTH = 64;

/** An arithmetic sequence from `from` toward `to` (inclusive) by `step`, formatted as decimal or hex. */
export function numberSet(spec: NumberSpec): PayloadSet {
  const step = spec.step && spec.step !== 0 ? Math.abs(spec.step) : 1;
  const ascending = spec.to >= spec.from;
  const span = Math.abs(spec.to - spec.from);
  const raw = Number.isFinite(span) ? Math.floor(span / step) + 1 : 0;
  const count = clampCount(raw);
  const format = (n: number): string => {
    const digits = spec.format === 'hex' ? Math.abs(n).toString(16) : Math.abs(n).toString(10);
    const width = Math.min(MAX_MIN_WIDTH, Math.max(0, Math.floor(Number(spec.minWidth) || 0)));
    const padded = width ? digits.padStart(width, '0') : digits;
    return (n < 0 ? '-' : '') + padded;
  };
  return {
    count, capped: raw > MAX_SET_COUNT,
    values: () => (function* () {
      for (let i = 0; i < count; i++) yield format(spec.from + (ascending ? i * step : -i * step));
    })(),
  };
}

export interface BruteForceSpec {
  charset: string;
  minLength: number;
  maxLength: number;
}
/** Every string of length minLength..maxLength over `charset` (odometer order). Count can be enormous: it is capped. */
export function bruteForceSet(spec: BruteForceSpec): PayloadSet {
  const chars = [...spec.charset];
  const min = Math.max(0, Math.floor(spec.minLength));
  const max = Math.max(min, Math.floor(spec.maxLength));
  let raw = 0;
  for (let len = min; len <= max && raw <= MAX_SET_COUNT; len++) raw += chars.length ** len;
  const count = clampCount(raw);
  return {
    count, capped: raw > MAX_SET_COUNT,
    values: () => (function* () {
      let produced = 0;
      for (let len = min; len <= max; len++) {
        const indices = new Array(len).fill(0);
        for (;;) {
          if (produced++ >= count) return;
          yield indices.map(i => chars[i]).join('');
          let pos = len - 1;
          while (pos >= 0) {
            if (++indices[pos] < chars.length) break;
            indices[pos] = 0;
            pos--;
          }
          if (pos < 0) break;
        }
      }
    })(),
  };
}

function clampCount(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_SET_COUNT);
}
