/**
 * Pure mapping between a paused CDP Fetch response and an editable raw HTTP message, and back to the
 * Fetch.fulfillRequest parameters. No chrome.*; the service worker feeds it the paused response (status +
 * headers, body fetched separately through Fetch.getResponseBody) and the (possibly edited) text the user
 * forwards. Canonical serialization (http/serialize.ts) is the injection boundary: a CR, LF or NUL in an
 * edited field can never smuggle an extra header. Mirror of edit.ts on the request side.
 */
import { base64Decode, base64Encode, utf8Decode } from '../bytes';
import { parseResponse } from '../http/parse';
import { serializeResponse } from '../http/serialize';
import type { Header, RawResponse } from '../http/types';

export interface PausedResponse {
  status: number;
  /** HTTP reason phrase (may be empty: HTTP/2 has none). */
  statusText?: string;
  headers: Header[];
  /** Response body, base64 as CDP's Fetch.getResponseBody delivers it (undefined when it has not been read). */
  bodyB64?: string;
}

/** Fetch.fulfillRequest parameters (minus requestId, which the service adds). `body` is base64 (omitted when empty). */
export interface FulfillParams {
  responseCode: number;
  responseHeaders: { name: string; value: string }[];
  body?: string;
}

/**
 * Renders a paused response as an editable raw HTTP/1.1 message (status line + headers + body). When no body
 * has been read yet the message ends at the blank line, so the service can append the body text later.
 */
export function renderPausedResponse(p: PausedResponse): string {
  const body = p.bodyB64 ? base64Decode(p.bodyB64) : new Uint8Array();
  const res: RawResponse = {
    version: 'HTTP/1.1', status: p.status, reason: p.statusText ?? '', headers: p.headers, body,
  };
  return utf8Decode(serializeResponse(res));
}

export type ForwardedResponse =
  | { ok: true; responseCode: number; responseHeaders: { name: string; value: string }[]; body: string }
  | { ok: false; error: string };

/**
 * Parses the forwarded raw response into Fetch.fulfillRequest parameters. The status line gives `responseCode`,
 * the parsed headers become `responseHeaders`, and the body is re-encoded to base64 (empty string when there is
 * none). Returns an error instead of throwing on an unparseable message.
 */
export function parseForwardedResponse(raw: string): ForwardedResponse {
  const parsed = parseResponse(raw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const res = parsed.value;
  const responseHeaders = res.headers.filter(h => h.name.trim() !== '').map(h => ({ name: h.name, value: h.value }));
  return { ok: true, responseCode: res.status, responseHeaders, body: res.body.length ? base64Encode(res.body) : '' };
}
