/**
 * PURE token-randomness analysis (Burp "Sequencer" parity, simplified). Takes a sample of token strings and returns
 * character- and bit-level statistics: per-position Shannon entropy, an effective-entropy estimate, a monobit
 * (frequency) check and a Wald–Wolfowitz runs check over the sample's bytes. Deterministic; no DOM/chrome/network.
 */
import { utf8Encode } from '../bytes';

export type Quality = 'empty' | 'poor' | 'weak' | 'reasonable';

export interface BitStats {
  total: number;
  ones: number;
  /** Fraction of 1-bits; ideal ≈ 0.5. */
  onesRatio: number;
  observedRuns: number;
  /** Expected runs for the observed 1/0 balance (Wald–Wolfowitz). */
  expectedRuns: number;
  /** observedRuns / expectedRuns; ideal ≈ 1. */
  runsRatio: number;
}

export interface SequencerReport {
  total: number;
  unique: number;
  duplicates: number;
  minLength: number;
  maxLength: number;
  sameLength: boolean;
  alphabetSize: number;
  /** Overall Shannon entropy per character, in bits (0..log2(alphabet)). */
  charEntropyBits: number;
  /** Per-position entropy in bits, only when every token has the same length. */
  positionEntropyBits: number[] | null;
  /** Sum of positionEntropyBits — the headline "effective entropy" in bits. Null for variable-length samples. */
  effectiveEntropyBits: number | null;
  bits: BitStats;
  quality: Quality;
}

function shannon(counts: Iterable<number>, n: number): number {
  if (n <= 0) return 0;
  let h = 0;
  for (const c of counts) {
    if (c > 0) { const p = c / n; h -= p * Math.log2(p); }
  }
  return h;
}

function bitStats(tokens: readonly string[]): BitStats {
  let total = 0;
  let ones = 0;
  let runs = 0;
  let prevBit = -1;
  for (const token of tokens) {
    for (const byte of utf8Encode(token)) {
      for (let i = 7; i >= 0; i--) {
        const bit = (byte >> i) & 1;
        total++;
        if (bit === 1) ones++;
        if (bit !== prevBit) { runs++; prevBit = bit; }
      }
    }
  }
  const zeros = total - ones;
  // Expected runs for a random sequence with this 1/0 balance: 1 + 2·n1·n0/n.
  const expectedRuns = total > 0 ? 1 + (2 * ones * zeros) / total : 0;
  return {
    total, ones,
    onesRatio: total > 0 ? ones / total : 0,
    observedRuns: runs,
    expectedRuns,
    runsRatio: expectedRuns > 0 ? runs / expectedRuns : 0,
  };
}

function gradeQuality(report: Omit<SequencerReport, 'quality'>): Quality {
  if (report.total < 2) return report.total === 0 ? 'empty' : 'poor';
  const avgLen = (report.minLength + report.maxLength) / 2 || 1;
  const estimate = report.effectiveEntropyBits ?? report.charEntropyBits * avgLen;
  const balanced = Math.abs(report.bits.onesRatio - 0.5) < 0.1 && Math.abs(report.bits.runsRatio - 1) < 0.25;
  if (report.duplicates > 0 || estimate < 32) return 'poor';
  if (estimate < 64 || !balanced) return 'weak';
  return 'reasonable';
}

/** Analyzes a sample of token strings. Empty/whitespace tokens are dropped first. */
export function analyzeTokens(rawTokens: readonly string[]): SequencerReport {
  const tokens = rawTokens.map(t => t.trim()).filter(t => t.length > 0);
  const total = tokens.length;
  const unique = new Set(tokens).size;

  // A linear pass: Math.min(...lengths) spreads the array onto the call stack and overflows on large samples.
  let minLength = total > 0 ? Infinity : 0;
  let maxLength = 0;
  for (const t of tokens) {
    if (t.length < minLength) minLength = t.length;
    if (t.length > maxLength) maxLength = t.length;
  }
  const sameLength = total > 0 && minLength === maxLength;

  const alphabet = new Set<string>();
  const overallCounts = new Map<string, number>();
  for (const token of tokens) {
    for (const ch of token) {
      alphabet.add(ch);
      overallCounts.set(ch, (overallCounts.get(ch) ?? 0) + 1);
    }
  }
  const totalChars = [...overallCounts.values()].reduce((a, b) => a + b, 0);
  const charEntropyBits = shannon(overallCounts.values(), totalChars);

  let positionEntropyBits: number[] | null = null;
  let effectiveEntropyBits: number | null = null;
  if (sameLength && total > 1) {
    positionEntropyBits = [];
    for (let i = 0; i < minLength; i++) {
      const counts = new Map<string, number>();
      for (const token of tokens) counts.set(token[i], (counts.get(token[i]) ?? 0) + 1);
      positionEntropyBits.push(shannon(counts.values(), total));
    }
    effectiveEntropyBits = positionEntropyBits.reduce((a, b) => a + b, 0);
  }

  const base: Omit<SequencerReport, 'quality'> = {
    total, unique, duplicates: total - unique,
    minLength, maxLength, sameLength,
    alphabetSize: alphabet.size,
    charEntropyBits, positionEntropyBits, effectiveEntropyBits,
    bits: bitStats(tokens),
  };
  return { ...base, quality: gradeQuality(base) };
}
