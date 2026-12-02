import { diffLines } from '../../core/diff';
import { utf8Decode } from '../../core/bytes';
import { redactBody } from '../../core/export/redact';
import type { Header } from '../../core/http/types';
import type { CapturedResponseSnapshot } from '../../shared/db';
import type { BodyInfo, Exchange } from '../../shared/model';

const MAX_PREVIEW_BYTES = 64 * 1024;
const NO_BYTES = new Uint8Array();
type Difference = 'equal' | 'different' | 'incomplete';

function describe({ exchange, body }: CapturedResponseSnapshot) {
  const { state, size, truncated } = exchange.responseBody;
  const bodyInfo: BodyInfo = {
    state: state === 'captured' && !body ? 'unavailable-evicted' : state,
    size: body?.data.byteLength ?? size,
    truncated,
  };
  return {
    host: exchange.host,
    tabId: exchange.tabId,
    startedAt: exchange.startedAt,
    status: exchange.status,
    wireStatus: exchange.wireStatus,
    source: exchange.source,
    headersSource: exchange.responseHeadersSource,
    bodyInfo,
  };
}

function headersText(headers: readonly Header[], other: readonly Header[], mask: string, changed: string) {
  const byName = new Map<string, string[]>();
  for (const header of other) {
    const name = header.name.toLowerCase();
    const values = byName.get(name);
    if (values) values.push(header.value);
    else byName.set(name, [header.value]);
  }

  const seen = new Map<string, number>();
  return headers.map(header => {
    const name = header.name.toLowerCase();
    const index = seen.get(name) ?? 0;
    seen.set(name, index + 1);
    const counterpart = byName.get(name)?.[index];
    return `${name}: ${counterpart !== undefined && counterpart !== header.value ? changed : mask}\n`;
  }).join('');
}

function compareHeaders(left: Exchange, right: Exchange) {
  const a = left.responseHeaders;
  const b = right.responseHeaders;
  const sameSource = left.responseHeadersSource !== undefined
    && left.responseHeadersSource === right.responseHeadersSource;
  if (!a || !b) return { verdict: 'incomplete' as const, diff: null, sameSource };

  // Compare original values, then build a display-only diff that carries no values.
  const equal = a.length === b.length && a.every((h, i) =>
    h.name.toLowerCase() === b[i].name.toLowerCase() && h.value === b[i].value);
  const verdict: Difference = !equal ? 'different' : sameSource ? 'equal' : 'incomplete';
  return {
    verdict,
    diff: equal ? null : diffLines(headersText(a, b, '●', '● ←'), headersText(b, a, '●', '● →')),
    sameSource,
  };
}

function savedBytes({ exchange, body }: CapturedResponseSnapshot): Uint8Array | undefined {
  if (exchange.responseBody.state === 'none' && exchange.status !== undefined
    && !exchange.flags.includes('incomplete') && !exchange.flags.includes('failed')) return NO_BYTES;
  if (exchange.responseBody.state === 'captured') return body?.data;
  return undefined;
}

function compareBytes(a: Uint8Array, b: Uint8Array, cutA: boolean, cutB: boolean): Difference {
  const sharedLength = Math.min(a.length, b.length);
  for (let i = 0; i < sharedLength; i++) {
    if (a[i] !== b[i]) return 'different';
  }
  if ((a.length < b.length && !cutA) || (b.length < a.length && !cutB)) return 'different';
  return cutA || cutB ? 'incomplete' : 'equal';
}

function bodyFormat(exchange: Exchange) {
  const contentType = exchange.responseBody.mimeType ?? exchange.mimeType;
  const mime = contentType?.split(';', 1)[0].trim().toLowerCase();
  if (mime?.endsWith('/json') || mime?.endsWith('+json')) return 'application/json';
  if (mime === 'application/x-www-form-urlencoded') return mime;
  return undefined;
}

function structuredPreview(data: Uint8Array, mime: string): string | undefined {
  if (data.byteLength > MAX_PREVIEW_BYTES) return undefined;
  if (data.byteLength === 0) return '';
  // Keep opaque or malformed payloads out of the preview. A summary remains available.
  const text = utf8Decode(data);
  if (text.includes('\uFFFD')) return undefined;
  if (mime === 'application/x-www-form-urlencoded') {
    try { decodeURIComponent(text); } catch { return undefined; }
  }
  if (mime === 'application/json' && !/^[{\[]/.test(text.trimStart())) return undefined;
  const redacted = redactBody(text, mime);
  if (mime !== 'application/json' || redacted === '[REDACTED]') return redacted;
  return JSON.stringify(JSON.parse(redacted), null, 2);
}

function compareBodies(left: CapturedResponseSnapshot, right: CapturedResponseSnapshot) {
  const a = savedBytes(left);
  const b = savedBytes(right);
  const truncated = Boolean(left.exchange.responseBody.truncated || right.exchange.responseBody.truncated);
  if (!a || !b) return { verdict: 'incomplete' as const, diff: null, truncated };

  const verdict = compareBytes(a, b, Boolean(left.exchange.responseBody.truncated), Boolean(right.exchange.responseBody.truncated));
  const mime = bodyFormat(left.exchange);
  if (truncated || !mime || mime !== bodyFormat(right.exchange)) return { verdict, diff: null, truncated };

  const previewA = structuredPreview(a, mime);
  const previewB = structuredPreview(b, mime);
  return {
    verdict,
    diff: previewA !== undefined && previewB !== undefined && previewA !== previewB
      ? diffLines(previewA, previewB)
      : null,
    truncated,
  };
}

export function parseComparisonPair(data: unknown): [string, string] | null {
  if (!Array.isArray(data) || data.length !== 2) return null;
  const [leftId, rightId] = data;
  if (typeof leftId !== 'string' || !leftId || typeof rightId !== 'string' || !rightId) return null;
  return [leftId, rightId];
}

export function compareCapturedResponses(left: CapturedResponseSnapshot, right: CapturedResponseSnapshot) {
  const a = describe(left);
  const b = describe(right);
  const status: Difference = a.status === undefined || b.status === undefined ? 'incomplete'
    : a.status === b.status && (a.wireStatus ?? a.status) === (b.wireStatus ?? b.status) ? 'equal' : 'different';
  return { left: a, right: b, status, headers: compareHeaders(left.exchange, right.exchange), body: compareBodies(left, right) };
}

type Result = ReturnType<typeof compareCapturedResponses>;
export type ResponseComparisonMessage =
  | { type: 'ready'; result: Result }
  | { type: 'missing' }
  | { type: 'error'; reason?: string };
