/**
 * PURE Match & Replace rules (Burp-style silent auto-rewrites). A rule names a phase (request / response) and a
 * part of the message, holds a regex `match` and a `replace`, and is applied over a small plain string shape
 * (method / url / headers / body / status). No chrome.*, no bytes: the service builds the shape from the paused
 * message, applies the rules, and — when anything changed — resolves the pause immediately without a UI stop.
 *
 * An invalid regex makes the rule a silent no-op (never throws), matching runGrepMatch/runGrepExtract in the
 * Intruder grep core. The caller filters rules by phase before calling applyRules; applyRules dispatches by part.
 */
import { guardedRegex, MAX_REGEX_INPUT } from '../regex-guard';
export type MatchReplacePhase = 'request' | 'response';
export type MatchReplacePart = 'method' | 'url' | 'header' | 'body' | 'status';

export interface MatchReplaceRule {
  id: string;
  enabled: boolean;
  name?: string;
  phase: MatchReplacePhase;
  part: MatchReplacePart;
  /** Regex source, compiled with the global flag. An invalid source disables the rule (no-op). */
  match: string;
  replace: string;
}

/** The mutable string view of a paused message a rule set operates on. */
export interface MatchReplaceTarget {
  method: string;
  url: string;
  /** Header block as CRLF-joined "Name: value" lines (no trailing CRLF). */
  headers: string;
  body: string;
  /** Response status code as text (empty on the request side). */
  status: string;
}

const PART_FIELD: Record<MatchReplacePart, keyof MatchReplaceTarget> = {
  method: 'method', url: 'url', header: 'headers', body: 'body', status: 'status',
};

/** Compiles a rule pattern, refusing ReDoS-prone shapes (the rule then has no effect). */
function safeRegex(source: string): RegExp | null {
  return guardedRegex(source, 'g');
}

/** Applies one rule to a field's text. An empty match on the header part appends the replacement as a new line. */
function applyOne(part: MatchReplacePart, value: string, rule: MatchReplaceRule): string {
  if (rule.match === '') {
    // Empty match is Burp's "add" shorthand for headers; for every other part it targets nothing, so no-op.
    if (part === 'header') return value ? value + '\r\n' + rule.replace : rule.replace;
    return value;
  }
  const re = safeRegex(rule.match);
  if (!re || value.length > MAX_REGEX_INPUT) return value;
  return value.replace(re, rule.replace);
}

/**
 * Applies every enabled rule, in order, to its part of `target`, and returns a patched copy (the input is left
 * untouched). Disabled rules and rules whose regex does not compile are skipped. Rules are applied in sequence,
 * so a later rule sees the output of an earlier one.
 */
export function applyRules(rules: readonly MatchReplaceRule[], target: MatchReplaceTarget): MatchReplaceTarget {
  let out: MatchReplaceTarget = { ...target };
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const field = PART_FIELD[rule.part];
    out = { ...out, [field]: applyOne(rule.part, out[field], rule) };
  }
  return out;
}

/** True when two targets differ in any field — the signal that a rule set actually rewrote the message. */
export function targetChanged(a: MatchReplaceTarget, b: MatchReplaceTarget): boolean {
  return a.method !== b.method || a.url !== b.url || a.headers !== b.headers || a.body !== b.body || a.status !== b.status;
}

/** Serializes a header list to the CRLF-joined block MatchReplaceTarget.headers expects. */
export function headersToText(headers: readonly { name: string; value: string }[]): string {
  return headers.map(h => `${h.name}: ${h.value}`).join('\r\n');
}
