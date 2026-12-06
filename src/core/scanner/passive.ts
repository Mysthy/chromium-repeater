/**
 * PURE passive scanner (Burp "passive scan" parity). Each rule reads one already-captured exchange — headers plus
 * optional decoded response text — and returns findings. No network, no DOM, no chrome.*; findings carry stable
 * ids/markers and the UI localizes them. Rules never parse request/response bodies for execution, only for signals.
 */
import type { Header } from '../http/types';

export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface ScanTarget {
  method: string;
  url: string;
  host: string;
  status?: number;
  mimeType?: string;
  requestHeaders: readonly Header[];
  responseHeaders: readonly Header[];
  /** Decoded response body, capped by the caller. Omitted when the body is binary or unavailable. */
  responseBody?: string;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  /** Stable sub-reason for rules that fire for several reasons (e.g. which header), for the UI label. */
  marker?: string;
  /** Short dynamic evidence (cookie or param name, matched token, URL), already truncated. */
  evidence?: string;
}

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

const values = (headers: readonly Header[], name: string): string[] =>
  headers.filter(h => h.name.toLowerCase() === name).map(h => h.value);
const value = (headers: readonly Header[], name: string): string | undefined => values(headers, name)[0];

const isHtml = (t: ScanTarget): boolean => (t.mimeType ?? '').toLowerCase().includes('text/html');
function isHttps(t: ScanTarget): boolean {
  try { return new URL(t.url).protocol === 'https:'; } catch { return false; }
}
const truncate = (s: string, n = 120): string => (s.length > n ? s.slice(0, n) + '…' : s);

// Verbose-error signatures: framework stack traces and database errors that leak in a response body.
const ERROR_SIGNATURES = [
  'Traceback (most recent call last)', 'java.lang.', 'at System.', 'System.Web', 'SQLSTATE',
  'You have an error in your SQL syntax', 'ORA-0', 'PG::', 'Fatal error:', 'Warning:',
  'Microsoft OLE DB', 'Uncaught exception', 'StackTrace', '.rb:', 'org.springframework',
];

function missingSecurityHeaders(t: ScanTarget): Finding[] {
  if (!isHtml(t) || (t.status !== undefined && t.status >= 400)) return [];
  const out: Finding[] = [];
  const csp = value(t.responseHeaders, 'content-security-policy') ?? '';
  if (isHttps(t) && !value(t.responseHeaders, 'strict-transport-security')) {
    out.push({ ruleId: 'missing-security-header', severity: 'low', marker: 'hsts' });
  }
  if (!csp) out.push({ ruleId: 'missing-security-header', severity: 'low', marker: 'csp' });
  if ((value(t.responseHeaders, 'x-content-type-options') ?? '').toLowerCase() !== 'nosniff') {
    out.push({ ruleId: 'missing-security-header', severity: 'info', marker: 'x-content-type-options' });
  }
  if (!value(t.responseHeaders, 'x-frame-options') && !/frame-ancestors/i.test(csp)) {
    out.push({ ruleId: 'missing-security-header', severity: 'info', marker: 'x-frame-options' });
  }
  return out;
}

function insecureCookies(t: ScanTarget): Finding[] {
  const out: Finding[] = [];
  for (const raw of values(t.responseHeaders, 'set-cookie')) {
    const name = raw.split('=', 1)[0].trim();
    const attrs = raw.toLowerCase();
    if (isHttps(t) && !/;\s*secure(\s*;|\s*$)/.test(attrs)) {
      out.push({ ruleId: 'insecure-cookie', severity: 'medium', marker: 'secure', evidence: name });
    }
    if (!/;\s*httponly(\s*;|\s*$)/.test(attrs)) {
      out.push({ ruleId: 'insecure-cookie', severity: 'low', marker: 'httponly', evidence: name });
    }
    if (!/;\s*samesite\s*=/.test(attrs)) {
      out.push({ ruleId: 'insecure-cookie', severity: 'low', marker: 'samesite', evidence: name });
    }
  }
  return out;
}

function reflectedInput(t: ScanTarget): Finding[] {
  if (!t.responseBody) return [];
  let params: URLSearchParams;
  try { params = new URL(t.url).searchParams; } catch { return []; }
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const [name, val] of params) {
    if (val.length < 4 || /^[0-9]+$/.test(val) || seen.has(name)) continue;
    if (t.responseBody.includes(val)) {
      out.push({ ruleId: 'reflected-input', severity: 'medium', evidence: name });
      seen.add(name);
    }
  }
  return out;
}

function verboseError(t: ScanTarget): Finding[] {
  const out: Finding[] = [];
  if (t.status !== undefined && t.status >= 500) {
    out.push({ ruleId: 'verbose-error', severity: 'low', marker: 'status-5xx', evidence: String(t.status) });
  }
  if (t.responseBody) {
    const hit = ERROR_SIGNATURES.find(sig => t.responseBody!.includes(sig));
    if (hit) out.push({ ruleId: 'verbose-error', severity: 'medium', marker: 'stack-trace', evidence: hit });
  }
  return out;
}

function mixedContent(t: ScanTarget): Finding[] {
  if (!isHttps(t) || !isHtml(t) || !t.responseBody) return [];
  const out: Finding[] = [];
  const seen = new Set<string>();
  const re = /(?:src|href|action)\s*=\s*["']?(http:\/\/[^"'\s>]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t.responseBody)) !== null && out.length < 5) {
    const url = m[1];
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ ruleId: 'mixed-content', severity: 'medium', evidence: truncate(url) });
  }
  return out;
}

function permissiveCors(t: ScanTarget): Finding[] {
  const acao = value(t.responseHeaders, 'access-control-allow-origin');
  if (acao !== '*') return [];
  const creds = (value(t.responseHeaders, 'access-control-allow-credentials') ?? '').toLowerCase() === 'true';
  return [creds
    ? { ruleId: 'permissive-cors', severity: 'high', marker: 'wildcard-credentials' }
    : { ruleId: 'permissive-cors', severity: 'info', marker: 'wildcard' }];
}

const RULES: ((t: ScanTarget) => Finding[])[] = [
  missingSecurityHeaders, insecureCookies, reflectedInput, verboseError, mixedContent, permissiveCors,
];

/** Runs every passive rule over one exchange and returns its findings, most severe first. */
export function scanExchange(target: ScanTarget): Finding[] {
  const findings = RULES.flatMap(rule => rule(target));
  return findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

export const compareSeverity = (a: Severity, b: Severity): number => SEVERITY_ORDER[a] - SEVERITY_ORDER[b];
