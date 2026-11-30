import { utf8Decode, utf8Encode } from '../bytes';
import { getHeader, getHeaders } from './headers';
import { rememberWire } from './serialize';
import type { Header, ParseResult, RawRequest, RawResponse } from './types';

export { getHeader, getHeaders, removeHeader, setHeader } from './headers';
export { buildRawRequest } from './serialize';

const token = /^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/;

function splitMessage(input: Uint8Array | string) {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  let offset = 0;
  let startLine = '';
  const headers: Header[] = [];
  if (!bytes.length) throw new Error('Empty HTTP message');
  while (offset < bytes.length) {
    const lf = bytes.indexOf(10, offset);
    // A final line without a line feed is still a line: the message ended before the blank line.
    const terminated = lf !== -1;
    const lineEnd = terminated ? lf : bytes.length;
    const end = terminated && lf > offset && bytes[lf - 1] === 13 ? lf - 1 : lineEnd;
    const line = utf8Decode(bytes.subarray(offset, end));
    const first = offset === 0;
    offset = terminated ? lf + 1 : bytes.length;
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) throw new Error('Invalid control character in HTTP head');
    if (first) {
      startLine = line;
    } else if (!line) {
      return { startLine, headers, head: bytes.subarray(0, offset), body: Uint8Array.from(bytes.subarray(offset)), terminated: true };
    } else if (/^[ \t]/.test(line)) {
      if (!headers.length) throw new Error('Folded header has no preceding field');
      headers[headers.length - 1].value += ' ' + line.trim();
    } else {
      const colon = line.indexOf(':');
      const name = line.slice(0, colon).replace(/[ \t]+$/, '');
      if (colon === -1 || !token.test(name)) throw new Error('Invalid header line');
      headers.push({ name, value: line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '') });
    }
  }
  // EOF after the headers (with or without a trailing newline): empty body, byte-exact head.
  return { startLine, headers, head: bytes.subarray(0, bytes.length), body: new Uint8Array(), terminated: false };
}

function parse<T extends RawRequest | RawResponse>(input: Uint8Array | string,
  make: (line: string, headers: Header[], body: Uint8Array) => T): ParseResult<T> {
  try {
    const { startLine, head, headers, body, terminated } = splitMessage(input);
    const value = make(startLine, headers, body);
    const warnings: string[] = [];
    if (!terminated) warnings.push('Missing header terminator (blank line after headers)');
    if (getHeaders(headers, 'Content-Length').some(n => !/^\d+$/.test(n) || Number(n) !== body.length)) {
      warnings.push('Content-Length differs from body length');
    }
    if ('method' in value && value.version === 'HTTP/1.1' && !getHeader(headers, 'Host')) warnings.push('Missing Host for HTTP/1.1');
    if (getHeaders(headers, 'Transfer-Encoding').some(v => /(?:^|,)\s*chunked\s*(?:,|$)/i.test(v))) warnings.push('Chunked body not decoded');
    rememberWire(value, head);
    return { ok: true, value, warnings };
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) };
  }
}
export function parseRequest(input: Uint8Array | string): ParseResult<RawRequest> {
  return parse(input, (line, headers, body) => {
    const parts = /^(\S+)[ \t]+(\S+)[ \t]+(HTTP\/\d(?:\.\d)?)$/.exec(line);
    if (!parts || !token.test(parts[1])) throw new Error('Invalid HTTP request line');
    return { method: parts[1], target: parts[2], version: parts[3], headers, body };
  });
}
export function parseResponse(input: Uint8Array | string): ParseResult<RawResponse> {
  return parse(input, (line, headers, body) => {
    const parts = /^(HTTP\/\d(?:\.\d)?)[ \t]+(\d{3})(?:[ \t]+(.*))?$/.exec(line);
    if (!parts) throw new Error('Invalid HTTP response line');
    return { version: parts[1], status: Number(parts[2]), reason: parts[3] ?? '', headers, body };
  });
}
export function requestUrl(req: RawRequest, defaults: { scheme?: 'http' | 'https' } = {}): URL {
  if (/^https?:\/\//i.test(req.target)) return new URL(req.target);
  const host = getHeader(req.headers, 'host');
  if (!host || /[\s@/\\?#]/.test(host)) throw new Error('Missing or invalid Host');
  if (!req.target.startsWith('/')) throw new Error('Expected an origin-form target');
  return new URL((defaults.scheme ?? 'https') + '://' + host + req.target);
}
