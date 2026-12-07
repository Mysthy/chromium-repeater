import { utf8Encode } from '../bytes';
import { setHeader } from './headers';
import type { Header, RawRequest, RawResponse, WireInfo } from './types';

type Message = RawRequest | RawResponse;

const forbiddenControl = /[\r\n\0]/;

function startLine(msg: Message): string {
  if ('target' in msg) return [msg.method, msg.target, msg.version].join(' ');
  return [msg.version, String(msg.status).padStart(3, '0'), msg.reason].join(' ');
}
// Cheap content digest (length + FNV-1a): an edited body switches the message to canonical form,
// as the M1 contract requires, even after the object was cloned.
function bodyDigest(body: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) hash = Math.imul(hash ^ body[i], 0x01000193) >>> 0;
  return body.length + ':' + hash.toString(16);
}
function fingerprint(msg: Message): string {
  return JSON.stringify([startLine(msg), msg.headers.map(h => [h.name, h.value]), bodyDigest(msg.body)]);
}
export function rememberWire(msg: Message, head: Uint8Array): void {
  msg._wire = { head: Uint8Array.from(head), fingerprint: fingerprint(msg) };
}
function validWire(wire: unknown): wire is WireInfo {
  return typeof wire === 'object' && wire !== null
    && (wire as WireInfo).head instanceof Uint8Array && typeof (wire as WireInfo).fingerprint === 'string';
}

// Canonical serialization is the injection boundary: a CR, LF or NUL in any field would let an edited
// value smuggle extra headers or a second request.
function canonicalHead(msg: Message): Uint8Array {
  const parts = 'target' in msg ? [msg.method, msg.target, msg.version] : [msg.version, String(msg.status), msg.reason];
  for (const part of parts) {
    if (typeof part !== 'string' && typeof part !== 'number') throw new TypeError('Invalid start line field');
  }
  if (forbiddenControl.test(startLine(msg))) throw new Error('CR, LF or NUL is not allowed in the start line');
  for (const { name, value } of msg.headers) {
    if (forbiddenControl.test(name)) throw new Error('CR, LF or NUL is not allowed in header names');
    if (forbiddenControl.test(value)) throw new Error('CR, LF or NUL is not allowed in header values (' + name + ')');
  }
  return utf8Encode([startLine(msg), ...msg.headers.map(h => h.name + ': ' + h.value), '', ''].join('\r\n'));
}

function serialize(msg: Message): Uint8Array {
  const wire = msg._wire;
  const head = validWire(wire) && wire.fingerprint === fingerprint(msg) ? wire.head : canonicalHead(msg);
  const bytes = new Uint8Array(head.length + msg.body.length);
  bytes.set(head);
  bytes.set(msg.body, head.length);
  return bytes;
}
export const serializeRequest = (req: RawRequest): Uint8Array => serialize(req);
export const serializeResponse = (res: RawResponse): Uint8Array => serialize(res);

export function buildRawRequest(input: {
  method: string; url: string | URL; headers: Header[]; body: Uint8Array; version?: string;
  /** Keep a Host header the caller supplied (e.g. a Host-header-injection payload) instead of rewriting it. */
  keepHost?: boolean;
}): RawRequest {
  const url = new URL(input.url);
  const hasHost = input.headers.some(h => h.name.toLowerCase() === 'host');
  return {
    method: input.method, target: url.pathname + url.search, version: input.version ?? 'HTTP/1.1',
    headers: hasHost
      ? (input.keepHost ? input.headers : setHeader(input.headers, 'Host', url.host))
      : [{ name: 'Host', value: url.host }, ...input.headers],
    body: input.body,
  };
}
