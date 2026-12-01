import { hexdump, isProbablyText, utf8Decode } from '../../core/bytes';
import { diffBytes, diffLines, type LineDiffOp } from '../../core/diff';
import { getHeader, getHeaders } from '../../core/http/headers';
import { parseRequest } from '../../core/http/parse';
import type { Header, RawRequest } from '../../core/http/types';
import { hasBlockingIssues, lintRequest, type LintIssue, type LintSeverity } from '../../core/lint';
import { isValidTargetHost } from '../../shared/messages';
import type { RepeaterRun, RepeaterTab, RepeaterTarget } from '../../shared/model';

export type Scheme = RepeaterTarget['scheme'];

export const NEW_TAB_RAW = 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n';
export const NEW_TAB_TARGET: RepeaterTarget = { scheme: 'https', host: 'example.com' };
/** Response bodies are rendered up to this many bytes in the Raw view (the user can ask for more). */
export const DISPLAY_CAP = 512 * 1024;
/** Pretty printing parses and re-serializes the whole body, so it only runs for bodies up to this size. */
export const PRETTY_BUDGET = 256 * 1024;
/** The hex view shows one window of this many bytes at a time. */
export const HEX_WINDOW_BYTES = 16 * 1024;
export const OUTCOME_UNKNOWN_TEXT = 'Service worker restarted during send; not retried automatically';

/* ------------------------------------------------------------------ tabs */

export function nextOrder(tabs: readonly RepeaterTab[]): number {
  return tabs.reduce((max, tab) => Math.max(max, tab.order), -1) + 1;
}

export function createBlankTab(tabs: readonly RepeaterTab[], now: number, id: string): RepeaterTab {
  return {
    id,
    title: 'GET /',
    order: nextOrder(tabs),
    raw: NEW_TAB_RAW,
    target: { ...NEW_TAB_TARGET },
    createdAt: now,
    updatedAt: now,
  };
}

/** Pasted text becomes a CRLF message (lone LF or CR are converted), as the head must be CRLF on the wire. */
export function normalizePastedRaw(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\r\n');
}

/**
 * Inserts clipboard text into the paste dialog's text at the selection. The clipboard text comes straight from the
 * paste event, so every line break style (CRLF, lone CR, lone LF) becomes one line break regardless of how the
 * textarea would have folded it. The text stays in the textarea's own form (LF), so selection offsets match; the
 * request is converted to CRLF, body included, when the tab is created.
 */
export function pasteInto(text: string, start: number, end: number, clip: string): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, end, text.length));
  const to = Math.min(text.length, Math.max(start, end));
  const inserted = clip.replace(/\r\n|\r|\n/g, '\n');
  return { text: text.slice(0, from) + inserted + text.slice(to), caret: from + inserted.length };
}

export interface LineEndings {
  crlf: number;
  /** LF not preceded by CR. */
  lf: number;
  /** CR not followed by LF. */
  cr: number;
  kind: 'none' | 'crlf' | 'lf' | 'cr' | 'mixed';
  label: string;
  detail: string;
}

/** What the request text uses to end lines. A lone LF or CR inside a CRLF request is sent as typed. */
export function describeLineEndings(raw: string): LineEndings {
  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const lf = (raw.match(/(?<!\r)\n/g) ?? []).length;
  const cr = (raw.match(/\r(?!\n)/g) ?? []).length;
  const kinds = [crlf > 0, lf > 0, cr > 0].filter(Boolean).length;
  const kind: LineEndings['kind'] = kinds === 0 ? 'none' : kinds > 1 ? 'mixed' : crlf > 0 ? 'crlf' : lf > 0 ? 'lf' : 'cr';
  const parts = [
    crlf > 0 ? `${crlf} CRLF` : '',
    lf > 0 ? `${lf} lone LF` : '',
    cr > 0 ? `${cr} lone CR` : '',
  ].filter(Boolean);
  const label = { none: 'No line breaks', crlf: 'CRLF', lf: 'LF only', cr: 'CR only', mixed: 'Mixed line endings' }[kind];
  return { crlf, lf, cr, kind, label, detail: parts.join(', ') };
}

/** Edit the document with the separator the stored text already uses, so bytes survive a load/save round trip. */
export function lineSeparatorFor(raw: string): '\r\n' | '\n' {
  return raw.includes('\r\n') || !raw.includes('\n') ? '\r\n' : '\n';
}

export function tabTitleFor(req: Pick<RawRequest, 'method' | 'target'>): string {
  let path = req.target;
  if (/^https?:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      path = `${url.pathname}${url.search}`;
    } catch {
      // keep the raw target
    }
  }
  const title = `${req.method} ${path || '/'}`;
  return title.length > 48 ? `${title.slice(0, 47)}…` : title;
}

function targetFromUrl(url: URL): RepeaterTarget | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const target: RepeaterTarget = { scheme: url.protocol === 'http:' ? 'http' : 'https', host: url.hostname };
  if (url.port) target.port = Number(url.port);
  return isValidTargetHost(target.host) ? target : null;
}

/** Target from an absolute-form request target, otherwise from the Host header plus the chosen scheme. */
export function inferTarget(
  req: Pick<RawRequest, 'target' | 'headers'>,
  scheme: Scheme,
): { ok: true; target: RepeaterTarget } | { ok: false; error: string } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.target)) {
    let url: URL;
    try {
      url = new URL(req.target);
    } catch {
      return { ok: false, error: `The request target "${req.target}" is not a valid URL.` };
    }
    const target = targetFromUrl(url);
    return target
      ? { ok: true, target }
      : { ok: false, error: 'The absolute URL must use http or https and a plain host name.' };
  }
  if (!req.target.startsWith('/')) {
    return { ok: false, error: 'The request target must be an absolute URL or start with "/".' };
  }
  const host = getHeader(req.headers, 'host');
  if (!host) return { ok: false, error: 'Add a Host header, or use an absolute URL as the request target.' };
  if (/[\s@/\\?#]/.test(host)) return { ok: false, error: `The Host header "${host}" is not a valid host.` };
  let url: URL;
  try {
    url = new URL(`${scheme}://${host}`);
  } catch {
    return { ok: false, error: `The Host header "${host}" is not a valid host.` };
  }
  const target = targetFromUrl(url);
  return target ? { ok: true, target } : { ok: false, error: `The Host header "${host}" is not a valid host.` };
}

export type PasteResult = { ok: true; tab: RepeaterTab; warnings: string[] } | { ok: false; error: string };

export function createTabFromPaste(input: {
  text: string;
  scheme: Scheme;
  tabs: readonly RepeaterTab[];
  now: number;
  id: string;
}): PasteResult {
  if (!input.text.trim()) return { ok: false, error: 'Paste a raw HTTP request first.' };
  const raw = normalizePastedRaw(input.text.replace(/^\s*\r?\n/, ''));
  const parsed = parseRequest(raw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const inferred = inferTarget(parsed.value, input.scheme);
  if (!inferred.ok) return inferred;
  return {
    ok: true,
    warnings: parsed.warnings,
    tab: {
      id: input.id,
      title: tabTitleFor(parsed.value),
      order: nextOrder(input.tabs),
      raw,
      target: inferred.target,
      createdAt: input.now,
      updatedAt: input.now,
    },
  };
}

/** Moves `id` to `toIndex` (index in the resulting order) and renumbers; returns only tabs whose order changed. */
export function reorderTabs(tabs: readonly RepeaterTab[], id: string, toIndex: number): RepeaterTab[] {
  const sorted = [...tabs].sort((a, b) => a.order - b.order);
  const from = sorted.findIndex(tab => tab.id === id);
  if (from < 0) return sorted;
  const [moved] = sorted.splice(from, 1);
  sorted.splice(Math.max(0, Math.min(sorted.length, toIndex)), 0, moved);
  return sorted.map((tab, index) => (tab.order === index ? tab : { ...tab, order: index }));
}

/* ---------------------------------------------------------------- target */

export function formatHostPort(target: RepeaterTarget): string {
  return target.port === undefined ? target.host : `${target.host}:${target.port}`;
}

export function validTargetPort(port: unknown): boolean {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Empty text means "default port"; anything else must be an integer in 1-65535. */
export function parsePortInput(text: string): number | undefined | 'invalid' {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!/^\d{1,5}$/.test(trimmed)) return 'invalid';
  const port = Number(trimmed);
  return validTargetPort(port) ? port : 'invalid';
}

/** Origin of the target, or null while the host or port is invalid. */
export function targetOrigin(target: RepeaterTarget): string | null {
  if (!isValidTargetHost(target.host)) return null;
  if (target.port !== undefined && !validTargetPort(target.port)) return null;
  try {
    return new URL(`${target.scheme}://${formatHostPort(target)}`).origin;
  } catch {
    return null;
  }
}

/** Match pattern passed to chrome.permissions: the same `origin + '/*'` the service worker checks. */
export function originPattern(target: RepeaterTarget): string | null {
  const origin = targetOrigin(target);
  return origin === null ? null : `${origin}/*`;
}

/* ------------------------------------------------------------------ lint */

/** A lint issue, or a UI-level problem (parse error, bad target) that blocks sending as well. */
export interface EditorIssue {
  code: string;
  severity: LintSeverity;
  message: string;
  header?: string;
}

export interface Analysis {
  req?: RawRequest;
  url?: URL;
  issues: EditorIssue[];
  blocking: boolean;
  /** Why Send is disabled, empty when it is not. */
  explanation: string;
}

function requestPathAndQuery(req: RawRequest): string | null {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.target)) {
    try {
      const url = new URL(req.target);
      return `${url.pathname}${url.search}`;
    } catch {
      return null;
    }
  }
  return req.target.startsWith('/') ? req.target : null;
}

export function analyzeRequest(raw: string, target: RepeaterTarget): Analysis {
  const issues: EditorIssue[] = [];
  let lint: LintIssue[] = [];
  const finish = (req?: RawRequest, url?: URL): Analysis => {
    const errors = issues.filter(issue => issue.severity === 'error');
    const blocking = hasBlockingIssues(lint) || errors.some(issue => !lint.includes(issue as LintIssue));
    return {
      req,
      url,
      issues,
      blocking,
      explanation: blocking
        ? `Send is disabled until ${errors.length === 1 ? 'this error is' : `these ${errors.length} errors are`} fixed: ${errors.map(e => e.message).join(' ')}`
        : '',
    };
  };

  const parsed = parseRequest(raw);
  if (!parsed.ok) {
    issues.push({ code: 'PARSE_ERROR', severity: 'error', message: `The request cannot be parsed: ${parsed.error}.` });
    return finish();
  }
  const req = parsed.value;
  for (const warning of parsed.warnings) {
    if (warning.startsWith('Content-Length differs')) continue; // reported by lint with the header name
    issues.push({ code: 'PARSE_WARNING', severity: 'warning', message: warning });
  }

  const origin = targetOrigin(target);
  if (origin === null) {
    issues.push({
      code: 'INVALID_TARGET',
      severity: 'error',
      message: 'The destination is invalid: use a plain host name (no port, path or user info) and a port from 1 to 65535.',
    });
    return finish(req);
  }
  const path = requestPathAndQuery(req);
  if (path === null) {
    issues.push({
      code: 'BAD_REQUEST_TARGET',
      severity: 'error',
      message: 'The request target must be an absolute http(s) URL or start with "/".',
    });
    return finish(req);
  }
  let url: URL;
  try {
    url = new URL(origin + path);
  } catch {
    issues.push({ code: 'BAD_REQUEST_TARGET', severity: 'error', message: 'The request target does not form a valid URL.' });
    return finish(req);
  }
  lint = lintRequest(req, { url, transport: 'browser' });
  issues.push(...lint);
  return finish(req, url);
}

/* ---------------------------------------------------------------- status */

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'muted';

export function runStatusLabel(run: Pick<RepeaterRun, 'status' | 'blockReason' | 'error'>): {
  label: string;
  tone: Tone;
  detail?: string;
} {
  switch (run.status) {
    case 'pending':
      return { label: 'Pending', tone: 'info', detail: 'Waiting for the response.' };
    case 'completed':
      return { label: 'Completed', tone: 'ok' };
    case 'failed':
      return { label: 'Failed', tone: 'danger', detail: run.error || 'The request failed.' };
    case 'blocked':
      return { label: 'Blocked', tone: 'warn', detail: run.blockReason || 'The request was not sent.' };
    case 'outcome-unknown':
      return { label: 'Outcome unknown', tone: 'warn', detail: OUTCOME_UNKNOWN_TEXT };
  }
}

export function headersSourceLabel(source: 'webRequest' | 'fetch'): string {
  return source === 'webRequest' ? 'as reported by Chrome (webRequest)' : 'fetch (Set-Cookie hidden)';
}

export function statusLine(response: { status: number; statusText: string }): string {
  return `${response.status} ${response.statusText}`.trim();
}

export function responseNotes(run: Pick<RepeaterRun, 'response'>): string[] {
  const response = run.response;
  if (!response) return [];
  const notes: string[] = [];
  if (response.bodyState === 'unavailable-redirect') {
    notes.push('3xx bodies are unavailable in the browser transport.');
    if (response.redirectLocation) notes.push(`Redirect target: ${response.redirectLocation}`);
  } else if (response.bodyState === 'error') {
    notes.push('The body could not be read.');
  } else if (response.bodyState !== 'captured' && response.bodyState !== 'none') {
    notes.push(`Body not available (${response.bodyState}).`);
  }
  if (response.truncated) notes.push('The body was truncated at the size limit set in Settings.');
  return notes;
}

/* ----------------------------------------------------- header / body text */

/** `lowercaseNames` is for diffs: header names are case-insensitive, so `Accept` and `accept` are the same header. */
export function formatHeaderBlock(headers: readonly Header[], opts: { lowercaseNames?: boolean } = {}): string {
  return headers.map(h => `${opts.lowercaseNames ? h.name.toLowerCase() : h.name}: ${h.value}`).join('\n')
    + (headers.length ? '\n' : '');
}

/** Header block of the typed request of a run (what the user wrote), or null when it no longer parses. */
export function typedHeaderBlock(raw: string, opts: { lowercaseNames?: boolean } = {}): string | null {
  const parsed = parseRequest(raw);
  return parsed.ok ? formatHeaderBlock(parsed.value.headers, opts) : null;
}

/** Status line, then headers, for the diff. Set-Cookie values are added when fetch hid them from the header list. */
export function responseHeadText(run: Pick<RepeaterRun, 'response'>): string {
  const response = run.response;
  if (!response) return '(no response)\n';
  const headers = [...response.headers];
  if (response.setCookie?.length && getHeaders(headers, 'set-cookie').length === 0) {
    for (const value of response.setCookie) headers.push({ name: 'Set-Cookie', value });
  }
  return `${statusLine(response)}\n${formatHeaderBlock(headers)}`;
}

/**
 * The stored body of a run, or null when it is not available. An unavailable body (redirect, read error, not
 * captured) is never the same thing as an empty one.
 */
export function storedBody(run: Pick<RepeaterRun, 'response'>): Uint8Array | null {
  const response = run.response;
  if (!response) return null;
  if (response.bodyState === 'none') return response.body ?? new Uint8Array();
  if (response.bodyState === 'captured') return response.body ?? null;
  return null;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface ByteDiffSummary {
  sizeA: number;
  sizeB: number;
  changedBytes: number;
  insertedBytes: number;
  deletedBytes: number;
  truncated: boolean;
  coarse: boolean;
}

export function summarizeByteDiff(a: Uint8Array, b: Uint8Array): ByteDiffSummary {
  const { ranges, truncated, coarse } = diffBytes(a, b);
  const summary: ByteDiffSummary = {
    sizeA: a.length,
    sizeB: b.length,
    changedBytes: 0,
    insertedBytes: 0,
    deletedBytes: 0,
    truncated,
    coarse,
  };
  for (const range of ranges) {
    if (range.type === 'changed') summary.changedBytes += range.aEnd - range.aStart;
    else if (range.type === 'insert') summary.insertedBytes += range.bEnd - range.bStart;
    else if (range.type === 'delete') summary.deletedBytes += range.aEnd - range.aStart;
  }
  return summary;
}

type LineDiff = ReturnType<typeof diffLines>;
export type BodyComparison =
  | { kind: 'none' }
  /** At least one side has no stored body, so bodies cannot be compared. */
  | { kind: 'unavailable' }
  | { kind: 'text'; diff: LineDiff }
  | { kind: 'binary'; summary: ByteDiffSummary };

/**
 * identical: proven equal (status line, headers and every body byte; nothing cut or missing).
 * different: a difference was proven.
 * incomplete: no difference found, but part of the responses could not be compared (see `limits`).
 */
export type CompareVerdict = 'identical' | 'different' | 'incomplete';

export interface RunComparison {
  head: LineDiff;
  body: BodyComparison;
  verdict: CompareVerdict;
  /** Set when a run has no response at all; then nothing is compared. */
  missingResponse: boolean;
  /** Why an otherwise matching comparison is incomplete. */
  limits: string[];
  /** The runs whose stored body was cut at the size limit. */
  truncatedRuns: ('older' | 'newer')[];
}

/** Says which run stored only part of its body; differences after the cut cannot be seen. */
export function truncationNote(truncatedRuns: readonly ('older' | 'newer')[]): string {
  if (truncatedRuns.length === 0) return '';
  const who = truncatedRuns.length === 2 ? 'Both runs' : truncatedRuns[0] === 'older' ? 'The older run' : 'The newer run';
  return `${who} stored only part of the body (cut at the size limit set in Settings), so differences after the cut cannot be seen.`;
}

function isUnchanged(diff: LineDiff): boolean {
  return diff.ops.every(op => op.type === 'equal');
}

/**
 * Response diff: status line + headers as text, then the body as text or, for binary bodies, a byte summary. The
 * verdict never rests on the (capped) diff: heads are compared as strings and bodies byte for byte, so "a" and
 * "a\n", a different size, or a difference beyond a diff cap are all seen.
 */
export function compareRuns(a: Pick<RepeaterRun, 'response'>, b: Pick<RepeaterRun, 'response'>): RunComparison {
  const headA = responseHeadText(a);
  const headB = responseHeadText(b);
  const head = diffLines(headA, headB);
  const bytesA = storedBody(a);
  const bytesB = storedBody(b);
  const missingResponse = !a.response || !b.response;
  const truncatedRuns: RunComparison['truncatedRuns'] = [];
  if (a.response?.truncated) truncatedRuns.push('older');
  if (b.response?.truncated) truncatedRuns.push('newer');

  let body: BodyComparison;
  let bodiesDiffer: boolean | undefined;
  if (bytesA === null || bytesB === null) {
    body = { kind: 'unavailable' };
  } else {
    bodiesDiffer = !bytesEqual(bytesA, bytesB);
    if (bytesA.length === 0 && bytesB.length === 0) {
      body = { kind: 'none' };
    } else if (isProbablyText(bytesA) && isProbablyText(bytesB)) {
      body = { kind: 'text', diff: diffLines(utf8Decode(bytesA), utf8Decode(bytesB)) };
    } else {
      body = { kind: 'binary', summary: summarizeByteDiff(bytesA, bytesB) };
    }
  }

  const limits: string[] = [];
  let verdict: CompareVerdict;
  if (missingResponse) {
    verdict = 'incomplete';
  } else if (headA !== headB || bodiesDiffer === true) {
    verdict = 'different';
  } else {
    if (bodiesDiffer === undefined) limits.push('A response body is not available, so the bodies were not compared.');
    if (truncatedRuns.length > 0) limits.push(truncationNote(truncatedRuns));
    verdict = limits.length > 0 ? 'incomplete' : 'identical';
  }
  return { head, body, verdict, missingResponse, limits, truncatedRuns };
}

export interface DiffRow {
  kind: 'equal' | 'insert' | 'delete' | 'gap';
  text: string;
  /** 1-based line numbers on the left and right side. */
  a?: number;
  b?: number;
  hidden?: number;
}

const stripEol = (line: string) => line.replace(/\r?\n$|\r$/, '');

/** Flattens diff ops into rows, collapsing long unchanged stretches to `context` lines around each change. */
export function collapseDiff(ops: readonly LineDiffOp[], context = 3): DiffRow[] {
  const rows: DiffRow[] = [];
  ops.forEach((op, index) => {
    if (op.type !== 'equal') {
      op.lines.forEach((line, i) => {
        rows.push(op.type === 'delete'
          ? { kind: 'delete', text: stripEol(line), a: op.aStart + i + 1 }
          : { kind: 'insert', text: stripEol(line), b: op.bStart + i + 1 });
      });
      return;
    }
    const first = index === 0;
    const last = index === ops.length - 1;
    const head = first ? 0 : context;
    const tail = last ? 0 : context;
    const total = op.lines.length;
    const emit = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        rows.push({ kind: 'equal', text: stripEol(op.lines[i]), a: op.aStart + i + 1, b: op.bStart + i + 1 });
      }
    };
    if (first && last) {
      emit(0, Math.min(total, context * 2));
      if (total > context * 2) rows.push({ kind: 'gap', text: '', hidden: total - context * 2 });
    } else if (total <= head + tail + 1) {
      emit(0, total);
    } else {
      if (head > 0) emit(0, head);
      rows.push({ kind: 'gap', text: '', hidden: total - head - tail });
      if (tail > 0) emit(total - tail, total);
    }
  });
  return rows;
}

/** How many bytes to show after the user asks for more. */
export function nextDisplayLimit(current: number, total: number, chunk: number): number {
  return Math.min(total, current + chunk);
}

export function capBytes(bytes: Uint8Array, limit: number): { shown: Uint8Array; hidden: number } {
  if (bytes.length <= limit) return { shown: bytes, hidden: 0 };
  return { shown: bytes.subarray(0, limit), hidden: bytes.length - limit };
}

/* -------------------------------------------------------------- body view */

export type BodyMode = 'raw' | 'pretty' | 'hex';

export function prettyAllowed(length: number): boolean {
  return length <= PRETTY_BUDGET;
}

/** Pretty is the default only for text with a known structured format that fits the formatting budget. */
export function defaultBodyMode(input: { isText: boolean; prettyKind: string; length: number }): BodyMode {
  if (!input.isText) return 'hex';
  return input.prettyKind !== 'raw' && prettyAllowed(input.length) ? 'pretty' : 'raw';
}

export interface HexWindow {
  text: string;
  /** Offsets of the first byte shown and the one after the last. */
  start: number;
  end: number;
  total: number;
}

/** A hex dump of one bounded window of `bytes`; offsets in the dump are absolute. `start` is rounded down to a row. */
export function hexdumpWindow(bytes: Uint8Array, start: number, size = HEX_WINDOW_BYTES): HexWindow {
  const total = bytes.length;
  const from = Math.max(0, Math.min(total, Math.floor(start / 16) * 16));
  const end = Math.min(total, from + Math.max(16, Math.floor(size / 16) * 16));
  const text = hexdump(bytes.subarray(from, end))
    .replace(/^[0-9a-f]{8}/gm, offset => (parseInt(offset, 16) + from).toString(16).padStart(8, '0'));
  return { text, start: from, end, total };
}

/* ------------------------------------------------------------- navigation */

/** Index to focus after a Left/Right/Home/End key in a horizontal tab list (wraps around), or null when the key is not for us. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowRight':
      return (current + 1) % count;
    case 'ArrowLeft':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Next focusable element for Tab / Shift+Tab inside a modal dialog: the focus wraps instead of leaving it. */
export function nextFocusIndex(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return backwards ? count - 1 : 0;
  return backwards ? (current - 1 + count) % count : (current + 1) % count;
}

/* --------------------------------------------------------------- reloading */

/**
 * Tab list after re-reading IndexedDB while the user may have been editing: a tab with an unsaved draft, or a
 * newer in-memory version, keeps its in-memory content; tabs being closed stay closed; an unsaved new tab is kept.
 */
export function mergeLoadedTabs(
  stored: readonly RepeaterTab[],
  memory: readonly RepeaterTab[],
  drafts: ReadonlySet<string>,
  closing: ReadonlySet<string>,
): RepeaterTab[] {
  const memoryById = new Map(memory.map(tab => [tab.id, tab]));
  const merged = new Map<string, RepeaterTab>();
  for (const tab of stored) {
    if (closing.has(tab.id)) continue;
    const local = memoryById.get(tab.id);
    merged.set(tab.id, local && (drafts.has(tab.id) || local.updatedAt > tab.updatedAt) ? local : tab);
  }
  for (const local of memory) {
    if (!merged.has(local.id) && !closing.has(local.id) && drafts.has(local.id)) merged.set(local.id, local);
  }
  return [...merged.values()].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}
