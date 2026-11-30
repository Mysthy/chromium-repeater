import { utf8Encode } from '../bytes';
import { setHeader } from './headers';
import type { Header, RawRequest, RawResponse } from './types';

type Message = RawRequest | RawResponse;

function startLine(msg: Message): string {
  if ('target' in msg) return [msg.method, msg.target, msg.version].join(' ');
  return [msg.version, String(msg.status).padStart(3, '0'), msg.reason].join(' ');
}

// An independently owned snapshot also detects edits made in place to header arrays or body bytes.
const originals = new WeakMap<Message, { head: Uint8Array; fields: string; body: Uint8Array }>();
function fields(msg: Message): string {
  return JSON.stringify([startLine(msg), msg.headers.map(h => [h.name, h.value])]);
}
export function rememberWire(msg: Message, head: Uint8Array): void {
  originals.set(msg, { head: Uint8Array.from(head), fields: fields(msg), body: Uint8Array.from(msg.body) });
}

function serialize(msg: Message): Uint8Array {
  const old = originals.get(msg);
  const unchanged = old && old.fields === fields(msg) && old.body.length === msg.body.length
    && old.body.every((b, i) => b === msg.body[i]);
  const head = unchanged ? old.head : utf8Encode(
    [startLine(msg), ...msg.headers.map(h => h.name + ': ' + h.value), '', ''].join('\r\n'),
  );
  const bytes = new Uint8Array(head.length + msg.body.length);
  bytes.set(head);
  bytes.set(msg.body, head.length);
  return bytes;
}
export const serializeRequest = (req: RawRequest): Uint8Array => serialize(req);
export const serializeResponse = (res: RawResponse): Uint8Array => serialize(res);

export function buildRawRequest(input: {
  method: string; url: string | URL; headers: Header[]; body: Uint8Array; version?: string;
}): RawRequest {
  const url = new URL(input.url);
  return {
    method: input.method, target: url.pathname + url.search, version: input.version ?? 'HTTP/1.1',
    headers: setHeader(input.headers, 'Host', url.host), body: input.body,
  };
}
