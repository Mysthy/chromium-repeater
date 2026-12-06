/**
 * Intruder UI state and the mapping to the serializable StartIntruderRequest the service worker runs. Position
 * markers live inline in the editor text (the § section sign); the SW re-parses that text, so the UI only has to
 * keep valid marker text and the payload-set / grep configuration. Pure (no React, no chrome.*).
 */
import { countPositions, clearMarkers, insertMarkers, MARKER, parseMarked, type Range } from '../../core/intruder/markers';
import { autoRanges } from '../../core/intruder/markers';
import { attackSize, setsNeeded, type AttackType } from '../../core/intruder/attack';
import { toPlan, type PayloadSetConfig, type PayloadSetSpec } from '../../core/intruder/config';
import { clampRecursiveMax, isRecursiveGrepSpec } from '../../core/intruder/recursive';
import type { ProcessingRule } from '../../core/intruder/processing';
import type { GrepExtractRule, GrepMatchRule } from '../../core/intruder/extract';
import type { RepeaterTarget } from '../../shared/model';
import type { StartIntruderRequest } from '../../shared/messages';

export type SetKind = 'text' | 'numbers' | 'null' | 'brute' | 'recursive-grep';
export interface UiPayloadSet {
  id: string;
  kind: SetKind;
  text: string;
  from: string;
  to: string;
  step: string;
  format: 'decimal' | 'hex';
  minWidth: string;
  n: string;
  charset: string;
  min: string;
  max: string;
  /** recursive-grep: the seed payload, the regex that pulls the next payload from a response, its capture group, and a chain cap. */
  recInitial: string;
  recPattern: string;
  recGroup: string;
  recMax: string;
  rules: ProcessingRule[];
}
export interface UiGrepMatch { id: string; pattern: string; isRegex: boolean; caseSensitive: boolean }
export interface UiGrepExtract {
  id: string; mode: 'regex' | 'between'; pattern: string; group: string; start: string; end: string;
}
export interface IntruderState {
  title: string;
  markedRaw: string;
  target: RepeaterTarget;
  type: AttackType;
  sets: UiPayloadSet[];
  grepMatch: UiGrepMatch[];
  grepExtract: UiGrepExtract[];
  throttleMs: string;
  concurrency: string;
}

/** Worker-pool bounds mirrored from the service worker so the input can hint them (the SW clamps authoritatively). */
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 20;
export const DEFAULT_CONCURRENCY = 5;

export const MARKER_CHAR = MARKER;
export const DEFAULT_RAW = 'GET /?q=test HTTP/1.1\r\nHost: example.com\r\n\r\n';

let counter = 0;
const uid = (prefix: string) => prefix + '-' + (++counter) + '-' + Math.random().toString(36).slice(2, 7);

export function blankSet(): UiPayloadSet {
  return {
    id: uid('set'), kind: 'text', text: '', from: '1', to: '100', step: '1', format: 'decimal',
    minWidth: '', n: '10', charset: 'abcdefghijklmnopqrstuvwxyz', min: '1', max: '3',
    recInitial: '', recPattern: '', recGroup: '1', recMax: '100', rules: [],
  };
}

export function initialState(raw = DEFAULT_RAW, target: RepeaterTarget = { scheme: 'https', host: 'example.com' }): IntruderState {
  return {
    title: 'Intruder attack', markedRaw: raw, target, type: 'sniper',
    sets: [blankSet()], grepMatch: [], grepExtract: [], throttleMs: '0', concurrency: String(DEFAULT_CONCURRENCY),
  };
}

/** Number of payload-set editors the current attack type and position count need (at least one). */
export function neededSets(type: AttackType, markedRaw: string): number {
  return Math.max(1, setsNeeded(type, countPositions(markedRaw)));
}

export function positionCount(markedRaw: string): number {
  return countPositions(markedRaw);
}

/** Replaces the text with an auto-marked version (query / simple urlencoded body values). */
export function autoMark(markedRaw: string): string {
  const clean = clearMarkers(markedRaw);
  const ranges = autoRanges(clean);
  return insertMarkers(clean, ranges).ok ? markerText(clean, ranges) : clean;
}

export const clearMarks = (markedRaw: string): string => clearMarkers(markedRaw);

/** Wraps the [start,end) selection of the current text in markers (offsets into the marker-bearing text). */
export function markSelection(markedRaw: string, start: number, end: number): string {
  if (start === end) return markedRaw;
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  return markedRaw.slice(0, lo) + MARKER + markedRaw.slice(lo, hi) + MARKER + markedRaw.slice(hi);
}

function markerText(clean: string, ranges: Range[]): string {
  let out = '';
  let cursor = 0;
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    out += clean.slice(cursor, r.start) + MARKER + clean.slice(r.start, r.end) + MARKER;
    cursor = r.end;
  }
  return out + clean.slice(cursor);
}

/** True when the marker text parses (balanced §). */
export function markersValid(markedRaw: string): boolean {
  return parseMarked(markedRaw).ok;
}

function toSpec(set: UiPayloadSet): PayloadSetSpec {
  switch (set.kind) {
    case 'numbers':
      return {
        kind: 'numbers',
        spec: {
          from: Number(set.from), to: Number(set.to), step: Number(set.step) || 1, format: set.format,
          ...(set.minWidth.trim() ? { minWidth: Math.max(0, Math.floor(Number(set.minWidth) || 0)) } : {}),
        },
      };
    case 'null':
      return { kind: 'null', n: Math.max(0, Math.floor(Number(set.n) || 0)) };
    case 'brute':
      return { kind: 'brute', spec: { charset: set.charset, minLength: Number(set.min) || 0, maxLength: Number(set.max) || 0 } };
    case 'recursive-grep':
      return {
        kind: 'recursive-grep',
        initial: set.recInitial,
        // The extraction rule id is stable per set, so it names the grep-extract column the chain fills (→ Sequencer).
        extract: {
          id: 'rec-' + set.id, mode: 'regex', pattern: set.recPattern,
          ...(set.recGroup.trim() ? { group: Math.max(0, Math.floor(Number(set.recGroup) || 0)) } : {}),
        },
        max: clampRecursiveMax(Number(set.recMax) || undefined),
      };
    default:
      return { kind: 'text', text: set.text };
  }
}

function toSetConfigs(state: IntruderState): PayloadSetConfig[] {
  const needed = neededSets(state.type, state.markedRaw);
  return state.sets.slice(0, needed).map(s => ({ spec: toSpec(s), rules: s.rules }));
}

function toGrepMatch(rules: UiGrepMatch[]): GrepMatchRule[] {
  return rules.filter(r => r.pattern).map(r => ({ id: r.id, pattern: r.pattern, isRegex: r.isRegex, caseSensitive: r.caseSensitive }));
}
function toGrepExtract(rules: UiGrepExtract[]): GrepExtractRule[] {
  const out: GrepExtractRule[] = [];
  for (const r of rules) {
    if (r.mode === 'regex') {
      if (!r.pattern) continue;
      out.push({ id: r.id, mode: 'regex', pattern: r.pattern, ...(r.group.trim() ? { group: Math.max(0, Math.floor(Number(r.group) || 0)) } : {}) });
    } else if (r.start || r.end) {
      out.push({ id: r.id, mode: 'between', start: r.start, end: r.end });
    }
  }
  return out;
}

export function buildStartRequest(state: IntruderState): StartIntruderRequest {
  return {
    title: state.title.trim() || 'Intruder attack',
    target: state.target,
    markedRaw: state.markedRaw,
    type: state.type,
    sets: toSetConfigs(state),
    grepMatch: toGrepMatch(state.grepMatch),
    grepExtract: toGrepExtract(state.grepExtract),
    throttleMs: Math.max(0, Math.floor(Number(state.throttleMs) || 0)),
    concurrency: Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.floor(Number(state.concurrency) || DEFAULT_CONCURRENCY))),
  };
}

/** The number of requests the current config would send (null when the markers do not parse). */
export function estimateSize(state: IntruderState): { count: number; capped: boolean } | null {
  const parsed = parseMarked(state.markedRaw);
  if (!parsed.ok) return null;
  const sets = toSetConfigs(state);
  // A recursive-grep chain's length is unknown up front; show its configured maximum as an upper bound.
  const first = sets[0]?.spec;
  if (isRecursiveGrepSpec(first)) return { count: clampRecursiveMax(first.max), capped: false };
  return attackSize(toPlan({ marked: parsed.value, type: state.type, sets }));
}

export function newGrepMatch(): UiGrepMatch { return { id: uid('m'), pattern: '', isRegex: false, caseSensitive: false }; }
export function newGrepExtract(): UiGrepExtract { return { id: uid('x'), mode: 'between', pattern: '', group: '', start: '', end: '' }; }
