import { getHeaders } from './http/headers';
import type { RawRequest } from './http/types';

export type LintSeverity = 'error' | 'warning' | 'info';
export type LintCode = 'HOST_MISMATCH' | 'DOT_SEGMENTS' | 'BODY_ON_GET_HEAD' | 'DUPLICATE_CONTENT_LENGTH'
  | 'CONTENT_LENGTH_MISMATCH' | 'FORBIDDEN_METHOD' | 'UNOVERRIDABLE_HEADER' | 'BROWSER_MANAGED_HEADER'
  | 'REDIRECT_BODY_UNAVAILABLE';
export interface LintIssue { code: LintCode; severity: LintSeverity; message: string; header?: string }

export const UNOVERRIDABLE_HEADERS: ReadonlySet<string> = new Set([
  'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect', 'http2-settings',
]);
const forbidden = new Set([
  'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method',
  'connection', 'content-length', 'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive',
  'origin', 'referer', 'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via',
]);
export const DNR_OVERRIDE_HEADERS: ReadonlySet<string> = new Set([
  ...[...forbidden].filter(name => !UNOVERRIDABLE_HEADERS.has(name)), 'user-agent',
]);

export function isFetchForbiddenHeader(name: string, value?: string): boolean {
  const lower = name.toLowerCase();
  if (forbidden.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-')) return true;
  return /^(x-http-method|x-http-method-override|x-method-override)$/.test(lower)
    && (value ?? '').split(',').some(method => /^(TRACE|TRACK|CONNECT)$/i.test(method.trim()));
}
export const hasBlockingIssues = (issues: LintIssue[]): boolean => issues.some(i => i.severity === 'error');

function sameAuthority(authority: string, url: URL): boolean {
  if (!authority || /[\s@/\\?#]/.test(authority)) return false;
  try { return new URL(url.protocol + '//' + authority).host === url.host; } catch { return false; }
}

export function lintRequest(req: RawRequest, ctx: { url: URL; transport: 'browser' }): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (code: LintCode, severity: LintSeverity, message: string, header?: string) => {
    issues.push({ code, severity, message, ...(header ? { header } : {}) });
  };
  const hosts = getHeaders(req.headers, 'Host');
  if (hosts.some(host => !sameAuthority(host, ctx.url))) {
    add('HOST_MISMATCH', 'error', 'Host differs from the selected destination.', 'Host');
  }
  const path = req.target.split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/]*/i, '');
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) add('DOT_SEGMENTS', 'warning', 'The browser normalizes dot segments in this path.');
  if (/^(GET|HEAD)$/i.test(req.method) && req.body.length) add('BODY_ON_GET_HEAD', 'error', 'The browser cannot send a body with GET or HEAD.');
  if (/^(TRACE|TRACK|CONNECT)$/i.test(req.method)) add('FORBIDDEN_METHOD', 'error', 'The browser forbids this method.');
  const lengths = getHeaders(req.headers, 'Content-Length');
  if (lengths.length > 1) add('DUPLICATE_CONTENT_LENGTH', 'error', 'Multiple Content-Length headers.', 'Content-Length');
  if (lengths.some(n => !/^\d+$/.test(n) || Number(n) !== req.body.length)) {
    add('CONTENT_LENGTH_MISMATCH', 'warning', 'Content-Length differs from the body size.', 'Content-Length');
  }
  for (const { name } of req.headers) {
    const key = name.toLowerCase();
    if (UNOVERRIDABLE_HEADERS.has(key) || key.startsWith('proxy-')) {
      add('UNOVERRIDABLE_HEADER', 'error', 'The browser transport cannot override ' + name + '.', name);
    } else if (key.startsWith('sec-') || key === 'accept-encoding') {
      add('BROWSER_MANAGED_HEADER', 'warning', 'The browser manages ' + name + '.', name);
    }
  }
  add('REDIRECT_BODY_UNAVAILABLE', 'info', 'The browser does not expose redirect bodies.');
  return issues;
}
