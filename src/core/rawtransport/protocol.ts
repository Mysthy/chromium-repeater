/**
 * PURE wire protocol for the §11 raw-transport native-messaging host — OFFLINE SCAFFOLD.
 *
 * Raw-socket transport (HTTP request smuggling, raw HTTP/2, the single-packet attack) is IMPOSSIBLE from the
 * Chrome extension sandbox: it needs a SEPARATE native-messaging host binary installed outside the Web Store,
 * a large out-of-band deliverable that is NOT part of this extension. This module only DEFINES and VALIDATES
 * the JSON messages that would travel between the extension and such a host. It opens no sockets, performs no
 * I/O, and by itself puts nothing on any wire. No chrome.*, DOM, or network here — colocated *.test.ts only.
 *
 * Framing on the wire is Chrome's native-messaging stdio protocol (4-byte little-endian length prefix + UTF-8
 * JSON); that framing lives in the reference host under tools/native-host, not here. These are the decoded
 * message objects.
 */
import { base64Decode, base64Encode } from '../bytes';

/** Bumped when the message shape changes incompatibly. Both sides must agree. */
export const RAW_PROTOCOL_VERSION = 1;

/** Hard cap on an outgoing raw request (bytes), mirroring the repeater's generous ceiling. */
export const MAX_RAW_REQUEST_BYTES = 10 * 1024 * 1024;
/**
 * Hard cap on an incoming raw response (bytes). Chrome Native Messaging delivers at most 1 MiB per host→extension
 * message; the response travels base64-encoded (4/3) inside JSON, so ~768 KiB of raw bytes is the real ceiling.
 */
export const MAX_RAW_RESPONSE_BYTES = 768 * 1024;

export const MIN_PORT = 1;
export const MAX_PORT = 65535;
/** Longest timeout the extension will ask a host to honor (ms). */
export const MAX_TIMEOUT_MS = 600_000;

/** Extension → host: open a socket to host:port and write `rawBase64` verbatim, then read the response. */
export interface RawSendRequest {
  v: typeof RAW_PROTOCOL_VERSION;
  type: 'raw-send';
  /** Correlation id chosen by the caller (the bridge); echoed back in the response. */
  id: string;
  host: string;
  port: number;
  /** Wrap the socket in TLS before writing. */
  tls: boolean;
  /** Base64 of the exact bytes to put on the wire (no re-encoding by the host). */
  rawBase64: string;
  /** Overall deadline in ms. */
  timeoutMs: number;
  /** Optional connect-phase deadline in ms. */
  connectTimeoutMs?: number;
  /**
   * EXPERIMENTAL transport flags. A real host would implement them; the reference stub ignores them. They exist
   * so the wire shape is stable: raw HTTP/2 framing and the single-packet (last-byte-sync) attack.
   */
  http2?: boolean;
  singlePacket?: boolean;
}

export interface RawTiming {
  /** ms from send start to the first response byte. */
  ttfbMs?: number;
  /** ms from send start to the full response. */
  totalMs?: number;
}

/** Host → extension: the result of one RawSendRequest. */
export interface RawSendResponse {
  v: typeof RAW_PROTOCOL_VERSION;
  type: 'raw-result';
  /** Echoes the request id. */
  id: string;
  ok: boolean;
  /** Base64 of the raw response bytes; present when ok. */
  rawBase64?: string;
  timing?: RawTiming;
  /** Human-readable failure; present when !ok. */
  error?: string;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * A target host must be a bare hostname or a bracketed IPv6 literal: no userinfo, port, path, query, fragment,
 * backslash, percent-escape, whitespace or control character. Pure: a self-contained check (core must not depend
 * on the shared layer) that is deliberately strict about what a host string may contain.
 */
export function isValidRawHost(host: unknown): host is string {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) return false;
  if (/[\s\x00-\x1f\x7f/@?#\\%]/.test(host)) return false;
  if (host.startsWith('[')) return /^\[[0-9a-fA-F:]+\]$/.test(host);
  if (/[:[\]]/.test(host)) return false;
  return /^(?:[a-zA-Z0-9_-]+\.)*[a-zA-Z0-9_-]+\.?$/.test(host);
}

export function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT;
}

function isValidTimeout(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isInteger(ms) && ms >= 1 && ms <= MAX_TIMEOUT_MS;
}

function clampTimeout(ms: number): number {
  if (!Number.isFinite(ms)) return MAX_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.trunc(ms)));
}

/** True for a canonical base64 string (standard alphabet, 0-2 '=' padding, length a multiple of 4). */
export function isBase64(s: unknown): s is string {
  return typeof s === 'string' && s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);
}

/** Decoded byte length of a validated base64 string, without decoding it. */
export function base64ByteLength(s: string): number {
  if (s.length === 0) return 0;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - pad;
}

function isValidTiming(x: unknown): x is RawTiming {
  if (!isRecord(x)) return false;
  for (const key of ['ttfbMs', 'totalMs'] as const) {
    const v = x[key];
    if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) return false;
  }
  return true;
}

/** Strict structural + size validator for a host-bound request message. */
export function isValidRawSendRequest(x: unknown): x is RawSendRequest {
  if (!isRecord(x)) return false;
  if (x.v !== RAW_PROTOCOL_VERSION || x.type !== 'raw-send') return false;
  if (typeof x.id !== 'string' || !x.id) return false;
  if (!isValidRawHost(x.host) || !isValidPort(x.port)) return false;
  if (typeof x.tls !== 'boolean') return false;
  if (!isBase64(x.rawBase64)) return false;
  const size = base64ByteLength(x.rawBase64);
  if (size < 1 || size > MAX_RAW_REQUEST_BYTES) return false;
  if (!isValidTimeout(x.timeoutMs)) return false;
  if (x.connectTimeoutMs !== undefined && !isValidTimeout(x.connectTimeoutMs)) return false;
  if (x.http2 !== undefined && typeof x.http2 !== 'boolean') return false;
  if (x.singlePacket !== undefined && typeof x.singlePacket !== 'boolean') return false;
  return true;
}

/** Strict structural + size validator for a host response message. */
export function isValidRawSendResponse(x: unknown): x is RawSendResponse {
  if (!isRecord(x)) return false;
  if (x.v !== RAW_PROTOCOL_VERSION || x.type !== 'raw-result') return false;
  if (typeof x.id !== 'string' || !x.id) return false;
  if (typeof x.ok !== 'boolean') return false;
  if (x.ok) {
    if (!isBase64(x.rawBase64)) return false;
    if (base64ByteLength(x.rawBase64) > MAX_RAW_RESPONSE_BYTES) return false;
  } else if (x.error !== undefined && typeof x.error !== 'string') {
    return false;
  }
  if (x.timing !== undefined && !isValidTiming(x.timing)) return false;
  return true;
}

export interface RawRequestInput {
  /** Correlation id; the caller supplies it so this module stays deterministic (no crypto/global side effects). */
  id: string;
  host: string;
  port: number;
  tls: boolean;
  /** Exact bytes to put on the wire. */
  bytes: Uint8Array;
  timeoutMs: number;
  connectTimeoutMs?: number;
  http2?: boolean;
  singlePacket?: boolean;
}

/** Build a validated RawSendRequest from raw bytes. Throws (with a user-facing message) on bad input. */
export function encodeRawRequest(input: RawRequestInput): RawSendRequest {
  if (typeof input.id !== 'string' || !input.id) throw new Error('A correlation id is required.');
  if (!isValidRawHost(input.host)) throw new Error('Invalid target host.');
  if (!isValidPort(input.port)) throw new Error('Invalid target port.');
  if (!(input.bytes instanceof Uint8Array)) throw new Error('Request bytes must be a Uint8Array.');
  if (input.bytes.byteLength === 0) throw new Error('Request is empty.');
  if (input.bytes.byteLength > MAX_RAW_REQUEST_BYTES) throw new Error('Request exceeds the size limit.');

  const msg: RawSendRequest = {
    v: RAW_PROTOCOL_VERSION,
    type: 'raw-send',
    id: input.id,
    host: input.host,
    port: input.port,
    tls: !!input.tls,
    rawBase64: base64Encode(input.bytes),
    timeoutMs: clampTimeout(input.timeoutMs),
  };
  if (input.connectTimeoutMs !== undefined) msg.connectTimeoutMs = clampTimeout(input.connectTimeoutMs);
  if (input.http2) msg.http2 = true;
  if (input.singlePacket) msg.singlePacket = true;
  return msg;
}

export interface DecodedRawResponse {
  id: string;
  /** The raw response bytes. */
  bytes: Uint8Array;
  timing?: RawTiming;
}

/**
 * Validate and decode a host response into raw bytes. Throws when the message is malformed, reports a failure,
 * is missing its payload, or decodes to more than the size cap.
 */
export function decodeRawResponse(msg: unknown): DecodedRawResponse {
  if (!isValidRawSendResponse(msg)) throw new Error('Malformed raw-transport response.');
  if (!msg.ok) throw new Error(msg.error || 'Raw transport failed.');
  if (msg.rawBase64 === undefined) throw new Error('Response is missing its raw bytes.');
  const bytes = base64Decode(msg.rawBase64);
  if (bytes.byteLength > MAX_RAW_RESPONSE_BYTES) throw new Error('Response exceeds the size limit.');
  return { id: msg.id, bytes, ...(msg.timing ? { timing: msg.timing } : {}) };
}
