import { base64Encode, isProbablyText, utf8Decode } from '../bytes';
import { getHeader } from '../http/headers';
import type { BodyInfo, Exchange } from '../../shared/model';
import { redactBody, redactHeaders, redactUrl, redactUrlsInText, type RedactionPolicy } from './redact';

export interface ExportEntry { exchange: Exchange; requestBody?: Uint8Array; responseBody?: Uint8Array }
export interface ExportOptions { redact?: boolean; includeBodies: boolean; policy?: RedactionPolicy; creator: { name: string; version: string } }

export function exportContent(info: BodyInfo, bytes: Uint8Array | undefined, mimeType: string, opts: ExportOptions) {
  if (!opts.includeBodies || info.state !== 'captured' || !bytes) return {};
  const type = mimeType.split(';', 1)[0].toLowerCase().trim();
  if (opts.redact !== false) {
    const form = type === 'application/x-www-form-urlencoded';
    const json = type.endsWith('/json') || type.endsWith('+json');
    if (info.truncated || (!form && !json) || !isProbablyText(bytes)) return { _bodyOmitted: 'redaction' };
    const text = utf8Decode(bytes);
    if (form) {
      try { decodeURIComponent(text); } catch { return { _bodyOmitted: 'redaction' }; }
    } else if (!/^[{\[]/.test(text.trimStart())) return { _bodyOmitted: 'redaction' };
    const redacted = redactBody(text, mimeType, opts.policy);
    return redacted === '[REDACTED]' ? { _bodyOmitted: 'redaction' } : { text: redacted };
  }
  const textual = type.startsWith('text/') || /(?:[+/](?:json|xml)|\/(?:javascript|graphql|x-www-form-urlencoded))$/.test(type);
  const binary = /^(?:image|audio|video|font)\//.test(type) || /^application\/(?:octet-stream|pdf|zip|gzip)$/.test(type);
  if ((binary && !textual) || !isProbablyText(bytes)) return { text: base64Encode(bytes), encoding: 'base64' };
  const text = utf8Decode(bytes);
  return { text };
}
export function exportMetadata(e: Exchange, opts: ExportOptions): Exchange {
  if (opts.redact === false) return e;
  return { ...e, url: redactUrl(e.url, opts.policy), requestHeaders: redactHeaders(e.requestHeaders, opts.policy),
    responseHeaders: e.responseHeaders && redactHeaders(e.responseHeaders, opts.policy),
    ...(e.error === undefined ? {} : { error: redactUrlsInText(e.error, opts.policy) }) };
}
export function bodyMime(e: Exchange, part: 'request' | 'response'): string {
  if (part === 'request') return e.requestBody.mimeType || getHeader(e.requestHeaders, 'content-type') || '';
  return e.responseBody.mimeType || e.mimeType || getHeader(e.responseHeaders ?? [], 'content-type') || '';
}

function harEntry(input: ExportEntry, opts: ExportOptions) {
  const e = exportMetadata(input.exchange, opts);
  const requestMime = bodyMime(e, 'request');
  const responseMime = bodyMime(e, 'response');
  const request = exportContent(e.requestBody, input.requestBody, requestMime, opts);
  const response = exportContent(e.responseBody, input.responseBody, responseMime, opts);
  const elapsed = e.endedAt === undefined ? 0 : Math.max(0, e.endedAt - e.startedAt);
  const queryString: { name: string; value: string }[] = [];
  try { new URL(e.url).searchParams.forEach((value, name) => queryString.push({ name, value })); } catch { /* URL unavailable */ }
  const responseHeaders = e.responseHeaders ?? [];
  const version = e.httpVersion ?? '';
  return {
    startedDateTime: new Date(e.startedAt).toISOString(), time: elapsed,
    request: {
      method: e.method, url: e.url, httpVersion: version, headers: e.requestHeaders, cookies: [], queryString,
      headersSize: -1, bodySize: e.requestBody.size ?? input.requestBody?.length ?? -1, _bodyState: e.requestBody.state,
      ...(request._bodyOmitted ? { _bodyOmitted: request._bodyOmitted } : {}),
      ...(request.text === undefined ? {} : { postData: { mimeType: requestMime || 'application/octet-stream', ...request } }),
    },
    response: {
      status: e.status ?? 0, statusText: e.statusText ?? '', httpVersion: version, headers: responseHeaders, cookies: [],
      content: { size: e.responseBody.size ?? input.responseBody?.length ?? -1, mimeType: responseMime || 'application/octet-stream',
        _bodyState: e.responseBody.state, ...response },
      redirectURL: getHeader(responseHeaders, 'location') ?? '', headersSize: -1,
      bodySize: e.responseBody.size ?? input.responseBody?.length ?? -1, _bodyState: e.responseBody.state,
    },
    cache: {}, timings: { send: 0, wait: elapsed, receive: 0 }, _source: e.source, _flags: e.flags,
    ...(e.error === undefined ? {} : { _error: e.error }),
  };
}

export async function* exportHar(entries: AsyncIterable<ExportEntry>, opts: ExportOptions): AsyncGenerator<string> {
  yield '{"log":{"version":"1.2","creator":' + JSON.stringify(opts.creator) + ',"entries":[';
  let separator = '';
  for await (const entry of entries) {
    if (entry.exchange.kind === 'capture-gap') continue;
    yield separator + JSON.stringify(harEntry(entry, opts));
    separator = ',';
  }
  yield ']}}';
}
