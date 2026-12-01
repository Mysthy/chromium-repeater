import { isProbablyText, utf8Decode, utf8Encode } from '../../core/bytes';
import { DEFAULT_REDACTION, redactHeaders, type RedactionPolicy } from '../../core/export/redact';
import { getHeaders, removeHeader, setHeader } from '../../core/http/headers';
import type { Header } from '../../core/http/types';
import { isValidTargetHost } from '../../shared/messages';
import type { BodyInfo, BodyState, Exchange, ExchangeFlag, RepeaterTarget } from '../../shared/model';
import { formatBytes } from '../lib/format';

export interface SecretFieldInfo {
  key: string;
  index: number;
  name: string;
  maskedValue: string;
  rawValue: string;
}

export interface RawFormatOptions {
  redactSecrets?: boolean;
  revealedKeys?: ReadonlySet<string>;
  keyPrefix?: 'request' | 'response';
  policy?: RedactionPolicy;
}

export interface RepeaterRequestBuildResult {
  raw: string;
  note?: string;
  bodyOmitted: boolean;
  contentLengthAdjusted: boolean;
}

export function expandMultilineSetCookieHeaders(headers: readonly Header[]): Header[] {
  const out: Header[] = [];
  for (const header of headers) {
    if (header.name.toLowerCase() === 'set-cookie' && /[\r\n]/.test(header.value)) {
      const parts = header.value.split(/\r?\n/);
      for (const part of parts) {
        if (part.length === 0) continue;
        out.push({ name: header.name, value: part });
      }
    } else {
      out.push(header);
    }
  }
  return out;
}

export function secretFieldKey(prefix: 'request' | 'response', index: number): string {
  return `${prefix}:${index}`;
}

export function isSensitiveHeader(name: string, policy: RedactionPolicy = DEFAULT_REDACTION): boolean {
  const lower = name.toLowerCase();
  return policy.headerNames.some(candidate => candidate.toLowerCase() === lower);
}

export function maskHeaderForDisplay(
  header: Header,
  policy: RedactionPolicy = DEFAULT_REDACTION,
): { sensitive: boolean; displayValue: string } {
  if (!isSensitiveHeader(header.name, policy)) {
    return { sensitive: false, displayValue: header.value };
  }
  const [redacted] = redactHeaders([header], policy);
  return { sensitive: true, displayValue: redacted?.value ?? '[REDACTED]' };
}

export function collectSensitiveHeaders(
  headers: readonly Header[],
  prefix: 'request' | 'response',
  policy: RedactionPolicy = DEFAULT_REDACTION,
): SecretFieldInfo[] {
  const expanded = expandMultilineSetCookieHeaders(headers);
  const fields: SecretFieldInfo[] = [];
  for (let index = 0; index < expanded.length; index++) {
    const header = expanded[index];
    const { sensitive, displayValue } = maskHeaderForDisplay(header, policy);
    if (sensitive) {
      fields.push({
        key: secretFieldKey(prefix, index),
        index,
        name: header.name,
        maskedValue: displayValue,
        rawValue: header.value,
      });
    }
  }
  return fields;
}

function formatHeadersForDisplay(headers: readonly Header[], opts: RawFormatOptions = {}): Header[] {
  const expanded = expandMultilineSetCookieHeaders(headers);
  if (!opts.redactSecrets) return expanded;
  const prefix = opts.keyPrefix ?? 'request';
  const policy = opts.policy ?? DEFAULT_REDACTION;
  const revealed = opts.revealedKeys;
  return expanded.map((header, index) => {
    const key = secretFieldKey(prefix, index);
    if (revealed?.has(key)) return header;
    const { sensitive, displayValue } = maskHeaderForDisplay(header, policy);
    return sensitive ? { name: header.name, value: displayValue } : header;
  });
}

function normalizeDisplayVersion(version: string | undefined): string {
  if (!version || !version.trim()) return 'HTTP/1.1';
  const trimmed = version.trim();
  const match = /^http\/(\d+(?:\.\d+)?)$/i.exec(trimmed);
  if (match) return `HTTP/${match[1]}`;
  if (/^h2c?$/i.test(trimmed)) return 'HTTP/2';
  if (/^h3$/i.test(trimmed)) return 'HTTP/3';
  return trimmed;
}

function requestTargetFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname || '/'}${parsed.search}`;
  } catch {
    return rawUrl || '/';
  }
}

export function formatBodyForRaw(body: Uint8Array | undefined, bodyInfo?: BodyInfo): string {
  if (body && body.byteLength > 0) {
    if (isProbablyText(body)) return utf8Decode(body);
    return `<binary ${body.byteLength} bytes>`;
  }
  if (bodyInfo && bodyInfo.state !== 'none' && bodyInfo.state !== 'captured') {
    return `<body not captured: ${explainBodyState(bodyInfo)}>`;
  }
  return '';
}

export function buildRequestRaw(
  exchange: Exchange,
  body?: Uint8Array,
  opts: RawFormatOptions = {},
): string {
  const method = exchange.method || 'GET';
  const target = requestTargetFromUrl(exchange.url);
  const version = normalizeDisplayVersion(exchange.httpVersion);
  const headers = formatHeadersForDisplay(exchange.requestHeaders, { ...opts, keyPrefix: 'request' });
  const lines = [
    `${method} ${target} ${version}`,
    ...headers.map(h => `${h.name}: ${h.value}`),
    '',
    formatBodyForRaw(body, exchange.requestBody),
  ];
  return lines.join('\r\n');
}

export function buildResponseRaw(
  exchange: Exchange,
  body?: Uint8Array,
  opts: RawFormatOptions = {},
): string {
  const version = normalizeDisplayVersion(exchange.httpVersion);
  const hasStatus = exchange.status !== undefined;
  const statusLine = hasStatus
    ? `${version} ${exchange.status}${exchange.statusText ? ` ${exchange.statusText}` : ''}`
    : exchange.error
      ? `(No response — ${exchange.error})`
      : '(No response)';
  const headers = formatHeadersForDisplay(exchange.responseHeaders ?? [], { ...opts, keyPrefix: 'response' });
  const lines = [
    statusLine,
    ...headers.map(h => `${h.name}: ${h.value}`),
    '',
    formatBodyForRaw(body, exchange.responseBody),
  ];
  return lines.join('\r\n');
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function buildRepeaterRequest(exchange: Exchange, body?: Uint8Array): RepeaterRequestBuildResult {
  const method = exchange.method || 'GET';
  const target = requestTargetFromUrl(exchange.url);
  let hostHeader: string | undefined;
  try {
    hostHeader = new URL(exchange.url).host;
  } catch {
    hostHeader = exchange.host || undefined;
  }

  // Strip HTTP/2 pseudo-headers so parseRequest in core accepts the request cleanly.
  const filteredHeaders = exchange.requestHeaders.filter(h => !h.name.startsWith(':'));
  const hasHost = filteredHeaders.some(h => h.name.toLowerCase() === 'host');
  let headers: Header[] = !hasHost && hostHeader
    ? [{ name: 'Host', value: hostHeader }, ...filteredHeaders]
    : filteredHeaders.slice();

  const contentLengths = getHeaders(headers, 'content-length');
  const hasContentLength = contentLengths.length > 0;
  const hasNonZeroContentLength = contentLengths.some(val => {
    const trimmed = val.trim();
    return !/^\d+$/.test(trimmed) || Number(trimmed) > 0;
  });
  const hasTransferEncoding = getHeaders(headers, 'transfer-encoding').length > 0;

  let bodyText = '';
  let note: string | undefined;
  let bodyOmitted = false;
  let contentLengthAdjusted = false;

  if (body && body.byteLength > 0) {
    if (isProbablyText(body)) {
      bodyText = utf8Decode(body);
      const actualByteLen = utf8Encode(bodyText).byteLength;
      const clMatches = contentLengths.length === 1
        && /^\d+$/.test(contentLengths[0].trim())
        && Number(contentLengths[0].trim()) === actualByteLen;

      if (exchange.requestBody.truncated) {
        if (hasContentLength && !clMatches) {
          headers = setHeader(headers, 'Content-Length', String(actualByteLen));
          contentLengthAdjusted = true;
          note = `Request body was truncated during capture; Content-Length was updated to ${actualByteLen} bytes.`;
        } else {
          note = `Request body was truncated during capture (${formatBytes(actualByteLen)} available).`;
        }
      } else if (hasContentLength && !clMatches) {
        headers = setHeader(headers, 'Content-Length', String(actualByteLen));
        contentLengthAdjusted = true;
        note = `Content-Length was updated to match the ${actualByteLen}-byte captured body.`;
      }
    } else {
      // Binary body cannot be represented safely in the UTF-8 raw text editor.
      bodyOmitted = true;
      if (hasContentLength) {
        headers = removeHeader(headers, 'content-length');
        contentLengthAdjusted = true;
      }
      note = hasContentLength
        ? `Binary request body (${body.byteLength} bytes) was omitted and Content-Length was removed.`
        : `Binary request body (${body.byteLength} bytes) cannot be edited as text and was omitted.`;
    }
  } else {
    const bodyState = exchange.requestBody.state;
    const expectsBodyFromState = bodyState !== 'none' && (
      bodyState !== 'captured'
        ? (
          bodyState !== 'unavailable-webrequest'
          || hasNonZeroContentLength
          || hasTransferEncoding
          || (exchange.requestBody.size ?? 0) > 0
          || !BODYLESS_METHODS.has(method.toUpperCase())
        )
        : (exchange.requestBody.size ?? 0) > 0
    );

    if (expectsBodyFromState || hasNonZeroContentLength) {
      bodyOmitted = true;
      if (hasContentLength) {
        headers = removeHeader(headers, 'content-length');
        contentLengthAdjusted = true;
      }
      if (bodyState !== 'none' && bodyState !== 'captured') {
        const reason = explainBodyState(exchange.requestBody);
        note = hasContentLength
          ? `Original request body was not captured (${reason}); body was omitted and Content-Length was removed.`
          : `Original request body was not captured (${reason}); request body is empty.`;
      } else {
        note = hasContentLength
          ? 'Original request body bytes were unavailable; Content-Length was removed.'
          : 'Original request body bytes were unavailable; request body is empty.';
      }
    }
  }

  const lines = [
    `${method} ${target} HTTP/1.1`,
    ...headers.map(h => `${h.name}: ${h.value}`),
    '',
    bodyText,
  ];
  return {
    raw: lines.join('\r\n'),
    note,
    bodyOmitted,
    contentLengthAdjusted,
  };
}

export function buildRepeaterRequestRaw(exchange: Exchange, body?: Uint8Array): string {
  return buildRepeaterRequest(exchange, body).raw;
}

export function buildRepeaterTarget(rawUrl: string): RepeaterTarget {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Cannot send to Repeater: exchange URL is empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Cannot send to Repeater: invalid exchange URL "${trimmed}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Cannot send to Repeater: unsupported URL protocol "${parsed.protocol}".`);
  }
  const scheme: 'http' | 'https' = parsed.protocol === 'http:' ? 'http' : 'https';
  if (!isValidTargetHost(parsed.hostname)) {
    throw new Error(`Cannot send to Repeater: invalid target host "${parsed.hostname || '(empty)'}".`);
  }
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Cannot send to Repeater: invalid target port "${parsed.port}".`);
    }
    return { scheme, host: parsed.hostname, port };
  }
  return { scheme, host: parsed.hostname };
}

export function buildRepeaterTitle(exchange: Exchange): string {
  let path = '/';
  try {
    path = new URL(exchange.url).pathname || '/';
  } catch {
    path = exchange.url || '/';
  }
  return `${exchange.method || 'GET'} ${path}`;
}

export type HeaderProvenanceSource = 'cdp-extra' | 'cdp' | 'webRequest' | 'none' | undefined;

export function formatHeaderProvenance(source: HeaderProvenanceSource): string {
  switch (source) {
    case 'cdp-extra':
      return 'Headers as reported by Chrome (CDP extra info)';
    case 'cdp':
      return 'Headers as reported by Chrome (CDP)';
    case 'webRequest':
      return 'Headers as reported by Chrome (webRequest)';
    default:
      return 'Headers unavailable';
  }
}

export function explainBodyState(info: BodyInfo): string {
  switch (info.state) {
    case 'captured':
      return info.truncated
        ? `Body captured (truncated at ${formatBytes(info.size)})`
        : `Body captured (${formatBytes(info.size)})`;
    case 'none':
      return info.reason || 'No body';
    case 'pending':
      return info.reason || 'Body capture is still pending...';
    case 'skipped-out-of-scope':
      return info.reason || 'Skipped: URL is out of scope (capture bodies only in scope)';
    case 'skipped-mime':
      return info.reason || `Skipped: MIME type ${info.mimeType || 'unknown'} is not in body allowlist`;
    case 'skipped-too-large':
      if (info.reason) return info.reason;
      return info.size !== undefined
        ? `Skipped: ${formatBytes(info.size)} exceeds configured body size limit`
        : 'Skipped: body exceeds configured body size limit';
    case 'skipped-budget':
      return info.reason || 'Skipped: concurrent body capture memory budget exceeded';
    case 'unavailable-redirect':
      return info.reason || '3xx response bodies are unavailable in Chrome';
    case 'unavailable-evicted':
      return info.reason || 'Unavailable: Chrome evicted this body from its network buffer before capture';
    case 'unavailable-webrequest':
      return info.reason || 'Metadata-only capture (webRequest)';
    case 'unavailable-cache':
      return info.reason || 'Unavailable: served from cache without readable body';
    case 'evicted-lru':
      return info.reason || 'Evicted from local storage to stay within max body storage limit (LRU)';
    case 'error':
      return info.reason ? `Body capture error: ${info.reason}` : 'Body capture failed with an error';
  }
}

export function bodyStateBadge(state: BodyState): string {
  switch (state) {
    case 'captured': return 'captured';
    case 'none': return 'none';
    case 'pending': return 'pending';
    case 'skipped-out-of-scope': return 'out-of-scope';
    case 'skipped-mime': return 'skip-mime';
    case 'skipped-too-large': return 'too-large';
    case 'skipped-budget': return 'skip-budget';
    case 'unavailable-redirect': return '3xx-unavail';
    case 'unavailable-evicted': return 'evicted-cdp';
    case 'unavailable-webrequest': return 'meta-only';
    case 'unavailable-cache': return 'cache';
    case 'evicted-lru': return 'evicted-lru';
    case 'error': return 'error';
  }
}

export const FLAG_META: Record<ExchangeFlag, { icon: string; label: string; tooltip: string }> = {
  'ambiguous-collector': {
    icon: '?',
    label: 'ambig',
    tooltip: 'Ambiguous collector: request overlapped a collector transition or started before attach',
  },
  redirect: {
    icon: 'R',
    label: 'redir',
    tooltip: 'Redirect hop (3xx)',
  },
  'not-modified': {
    icon: '304',
    label: '304',
    tooltip: 'Wire status 304 Not Modified revalidated to cached response',
  },
  'from-cache': {
    icon: 'C',
    label: 'cache',
    tooltip: 'Served from browser cache',
  },
  'from-service-worker': {
    icon: 'SW',
    label: 'sw',
    tooltip: 'Served from page Service Worker',
  },
  popup: {
    icon: 'P',
    label: 'popup',
    tooltip: 'Captured in a popup opened from a recorded tab',
  },
  'child-target': {
    icon: 'T',
    label: 'child',
    tooltip: 'Captured from an auto-attached child target (iframe/worker)',
  },
  failed: {
    icon: '!',
    label: 'fail',
    tooltip: 'Network request failed',
  },
  incomplete: {
    icon: '~',
    label: 'incomp',
    tooltip: 'Incomplete exchange (missing start or finish events)',
  },
};
