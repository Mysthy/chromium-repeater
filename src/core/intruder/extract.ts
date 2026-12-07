/**
 * PURE grep for Intruder results. Two kinds of column over a response's text: grep-MATCH (does the response
 * contain this string/regex → a boolean flag column) and grep-EXTRACT (pull a value out → a string column, e.g.
 * a CSRF token or an error id). The caller passes already-decoded text, sliced to a byte/character budget, so this
 * module never touches bodies, bytes or chrome.*.
 */
import { guardedRegex } from '../regex-guard';

export interface GrepMatchRule {
  id: string;
  /** Plain substring unless `isRegex`. */
  pattern: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
}

export type GrepExtractRule =
  | { id: string; mode: 'regex'; pattern: string; group?: number; caseSensitive?: boolean }
  | { id: string; mode: 'between'; start: string; end: string };

/** For each rule, whether `text` contains the pattern. An invalid regex yields false rather than throwing. */
export function runGrepMatch(text: string, rules: readonly GrepMatchRule[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const rule of rules) {
    if (rule.isRegex) {
      const re = compile(rule.pattern, rule.caseSensitive);
      out[rule.id] = re ? re.test(text) : false;
    } else {
      out[rule.id] = rule.caseSensitive
        ? text.includes(rule.pattern)
        : text.toLowerCase().includes(rule.pattern.toLowerCase());
    }
  }
  return out;
}

/** For each rule, the extracted value or null when nothing matched (or the regex was invalid). */
export function runGrepExtract(text: string, rules: readonly GrepExtractRule[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const rule of rules) {
    out[rule.id] = rule.mode === 'regex' ? extractRegex(text, rule) : extractBetween(text, rule.start, rule.end);
  }
  return out;
}

function extractRegex(text: string, rule: Extract<GrepExtractRule, { mode: 'regex' }>): string | null {
  const re = compile(rule.pattern, rule.caseSensitive);
  if (!re) return null;
  const match = re.exec(text);
  if (!match) return null;
  const group = rule.group ?? (match.length > 1 ? 1 : 0);
  return match[group] ?? null;
}

function extractBetween(text: string, start: string, end: string): string | null {
  const from = start ? text.indexOf(start) : 0;
  if (from === -1) return null;
  const valueStart = from + start.length;
  const to = end ? text.indexOf(end, valueStart) : text.length;
  if (to === -1) return null;
  return text.slice(valueStart, to);
}

function compile(pattern: string, caseSensitive?: boolean): RegExp | null {
  return guardedRegex(pattern, caseSensitive ? '' : 'i');
}
