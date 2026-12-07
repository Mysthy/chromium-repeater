/**
 * PURE helpers for the WebSocket Repeater: composing and previewing frames, and validating a target URL. A text
 * frame carries UTF-8; a binary frame is entered as hex. Sizes are capped like the capture path (32 KiB). No
 * chrome.*, no sockets, no I/O - the background service owns the live WebSocket; this module only shapes bytes.
 */
import { utf8Decode, utf8Encode } from '../bytes';

/** Hard per-frame cap, mirroring the capture path's MAX_FRAME_BYTES. */
export const MAX_WS_FRAME_BYTES = 32 * 1024;
/** Most concurrently-open repeater sessions. */
export const MAX_WS_SESSIONS = 16;
/** Most frames retained per session (older frames are dropped from the live log). */
export const MAX_FRAMES_PER_SESSION = 500;
/** Longest preview text kept per frame (characters). */
export const WS_PREVIEW_CHARS = 2048;

export type WsFrameKind = 'text' | 'binary';

/** True only for a ws:// or wss:// URL. */
export function isValidWsUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
}

/** Parse a hex string (whitespace ignored) into bytes; null when it is not valid, even-length hex. */
export function parseHex(input: string): Uint8Array | null {
  const clean = input.replace(/\s+/g, '');
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Lowercase hex of up to `cap` bytes. */
export function toHex(bytes: Uint8Array, cap = bytes.length): string {
  const n = Math.min(Math.max(0, cap), bytes.length);
  let out = '';
  for (let i = 0; i < n; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export type EncodeResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: 'hex' | 'too-large' };

/** Turn composer input into the bytes to put on the wire, enforcing the size cap. */
export function encodeFrame(kind: WsFrameKind, data: string): EncodeResult {
  let bytes: Uint8Array;
  if (kind === 'text') {
    bytes = utf8Encode(data);
  } else {
    const parsed = parseHex(data);
    if (!parsed) return { ok: false, error: 'hex' };
    bytes = parsed;
  }
  if (bytes.byteLength > MAX_WS_FRAME_BYTES) return { ok: false, error: 'too-large' };
  return { ok: true, bytes };
}

/** Bounded display text for a frame: text frames as UTF-8, binary frames as hex, truncated to WS_PREVIEW_CHARS. */
export function framePreview(kind: WsFrameKind, bytes: Uint8Array): string {
  // Only the bytes that can reach the preview are converted: an unbounded incoming frame must not cost O(size).
  const text = kind === 'text'
    ? utf8Decode(bytes.length > WS_PREVIEW_CHARS * 4 ? bytes.subarray(0, WS_PREVIEW_CHARS * 4) : bytes)
    : toHex(bytes, Math.ceil(WS_PREVIEW_CHARS / 2));
  return text.length > WS_PREVIEW_CHARS ? text.slice(0, WS_PREVIEW_CHARS) : text;
}
