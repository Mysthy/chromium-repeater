/**
 * PURE Decoder codecs and the transform pipeline (Burp "Decoder" parity). Every codec is byte-oriented so a chain
 * can mix text and binary stages; one-way codecs (hashes) expose only `encode`. gzip/deflate use the Web Streams
 * compression API, available in a service worker, a UI page and modern Node. No DOM, chrome.* or framework globals.
 */
import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../bytes';
import { base64UrlDecode, base64UrlEncode } from '../jwt';
import { md5 } from './md5';

export type CodecId =
  | 'url' | 'html' | 'base64' | 'base64url' | 'hex' | 'gzip' | 'deflate' | 'deflate-raw'
  | 'md5' | 'sha1' | 'sha256' | 'sha512';

export type CodecKind = 'text' | 'binary' | 'hash';

export interface Codec {
  id: CodecId;
  kind: CodecKind;
  /** Hashes and other one-way codecs have no meaningful `decode` and set this. */
  oneWay?: boolean;
  encode(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
  decode(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

const HEX = '0123456789abcdef';
const toHexBytes = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    out[i * 2] = HEX.charCodeAt(bytes[i] >>> 4);
    out[i * 2 + 1] = HEX.charCodeAt(bytes[i] & 15);
  }
  return out;
};

// --- URL percent-encoding (byte level) ---
// Unreserved per RFC 3986. Everything else is percent-escaped; decode reads %XX and leaves other bytes untouched.
const UNRESERVED = new Set<number>();
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~') UNRESERVED.add(ch.charCodeAt(0));

function urlEncode(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (const b of bytes) {
    if (UNRESERVED.has(b)) out.push(b);
    else { out.push(0x25, HEX.toUpperCase().charCodeAt(b >>> 4), HEX.toUpperCase().charCodeAt(b & 15)); }
  }
  return Uint8Array.from(out);
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function urlDecode(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x25) {
      const hi = hexNibble(bytes[i + 1] ?? -1);
      const lo = hexNibble(bytes[i + 2] ?? -1);
      if (hi < 0 || lo < 0) throw new Error('Invalid %-escape in URL input');
      out.push((hi << 4) | lo);
      i += 2;
    } else {
      out.push(bytes[i]);
    }
  }
  return Uint8Array.from(out);
}

// --- HTML entities (text level) ---
const HTML_ENCODE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const HTML_NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®',
  trade: '™', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»',
};

function htmlEncode(bytes: Uint8Array): Uint8Array {
  const text = utf8Decode(bytes);
  return utf8Encode(text.replace(/[&<>"']/g, ch => HTML_ENCODE[ch]));
}

function htmlDecode(bytes: Uint8Array): Uint8Array {
  const text = utf8Decode(bytes).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(HTML_NAMED, body) ? HTML_NAMED[body] : whole;
  });
  return utf8Encode(text);
}

// --- ASCII hex (text level) ---
function hexDecode(bytes: Uint8Array): Uint8Array {
  const clean = utf8Decode(bytes).replace(/[\s:]/g, '');
  if (clean.length % 2 !== 0) throw new Error('Hex input must have an even number of digits');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = hexNibble(clean.charCodeAt(i * 2));
    const lo = hexNibble(clean.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) throw new Error('Invalid hex digit');
    out[i] = (hi << 4) | lo;
  }
  return out;
}

// --- gzip / deflate via Web Streams ---
/** Hard ceiling on any (de)compressed output: a few KB of crafted gzip can otherwise expand to gigabytes. */
export const MAX_DECODED_BYTES = 16 * 1024 * 1024;

async function streamThrough(
  bytes: Uint8Array,
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> },
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  void writer.write(bytes.slice()).then(() => writer.close()).catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.length;
      if (total > MAX_DECODED_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Output exceeds ${MAX_DECODED_BYTES / (1024 * 1024)} MiB (possible decompression bomb)`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

const compress = (format: 'gzip' | 'deflate' | 'deflate-raw') =>
  (bytes: Uint8Array): Promise<Uint8Array> => streamThrough(bytes, new CompressionStream(format));
const decompress = (format: 'gzip' | 'deflate' | 'deflate-raw') =>
  (bytes: Uint8Array): Promise<Uint8Array> => streamThrough(bytes, new DecompressionStream(format));

// --- hashes ---
const noDecode = (label: string) => (): never => { throw new Error(`${label} is one-way and cannot be decoded`); };

async function webCryptoHash(alg: 'SHA-1' | 'SHA-256' | 'SHA-512', bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(alg, bytes.slice().buffer);
  return toHexBytes(new Uint8Array(digest));
}

export const CODECS: readonly Codec[] = [
  { id: 'url', kind: 'text', encode: urlEncode, decode: urlDecode },
  { id: 'html', kind: 'text', encode: htmlEncode, decode: htmlDecode },
  { id: 'base64', kind: 'text', encode: b => utf8Encode(base64Encode(b)), decode: b => base64Decode(utf8Decode(b)) },
  { id: 'base64url', kind: 'text', encode: b => utf8Encode(base64UrlEncode(b)), decode: b => base64UrlDecode(utf8Decode(b).trim()) },
  { id: 'hex', kind: 'text', encode: b => toHexBytes(b), decode: hexDecode },
  { id: 'gzip', kind: 'binary', encode: compress('gzip'), decode: decompress('gzip') },
  { id: 'deflate', kind: 'binary', encode: compress('deflate'), decode: decompress('deflate') },
  { id: 'deflate-raw', kind: 'binary', encode: compress('deflate-raw'), decode: decompress('deflate-raw') },
  { id: 'md5', kind: 'hash', oneWay: true, encode: b => toHexBytes(md5(b)), decode: noDecode('MD5') },
  { id: 'sha1', kind: 'hash', oneWay: true, encode: b => webCryptoHash('SHA-1', b), decode: noDecode('SHA-1') },
  { id: 'sha256', kind: 'hash', oneWay: true, encode: b => webCryptoHash('SHA-256', b), decode: noDecode('SHA-256') },
  { id: 'sha512', kind: 'hash', oneWay: true, encode: b => webCryptoHash('SHA-512', b), decode: noDecode('SHA-512') },
];

const BY_ID = new Map<CodecId, Codec>(CODECS.map(c => [c.id, c]));
export const getCodec = (id: CodecId): Codec | undefined => BY_ID.get(id);

export type Direction = 'encode' | 'decode';
export interface PipelineStep {
  codec: CodecId;
  direction: Direction;
}
export interface StageResult {
  step: PipelineStep;
  /** Output bytes of this stage, or null when the stage (or an earlier one) failed. */
  bytes: Uint8Array | null;
  error?: string;
}

/**
 * Runs the steps in order, each over the previous stage's output (the initial input for the first). A failed stage
 * records its error and leaves every later stage with a null output, so the UI can show exactly where a chain broke.
 */
export async function runPipeline(input: Uint8Array, steps: readonly PipelineStep[]): Promise<StageResult[]> {
  const results: StageResult[] = [];
  let current: Uint8Array | null = input;
  for (const step of steps) {
    if (current === null) { results.push({ step, bytes: null, error: 'skipped (earlier stage failed)' }); continue; }
    const codec = BY_ID.get(step.codec);
    if (!codec) { results.push({ step, bytes: null, error: `unknown codec ${step.codec}` }); current = null; continue; }
    try {
      // One-way codecs (hashes) only encode, whatever direction a stale UI step carries.
      const direction: Direction = codec.oneWay ? 'encode' : step.direction;
      const out: Uint8Array = await (direction === 'encode' ? codec.encode(current) : codec.decode(current));
      results.push({ step, bytes: out });
      current = out;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ step, bytes: null, error: message });
      current = null;
    }
  }
  return results;
}

// hex before the base64 family: a hex string is also valid base64 / base64url and would decode to garbage.
const SMART_ORDER: readonly CodecId[] = ['url', 'html', 'hex', 'base64', 'base64url', 'gzip'];
const looksLikeBase64 = (text: string): boolean => /^[A-Za-z0-9+/\s]+={0,2}$/.test(text) && text.replace(/\s/g, '').length >= 4;
const looksLikeBase64Url = (text: string): boolean => /^[A-Za-z0-9_-]+$/.test(text) && text.length >= 4;
const looksLikeHex = (text: string): boolean => {
  const clean = text.replace(/[\s:]/g, '');
  return /^[0-9a-fA-F\s:]+$/.test(text) && clean.length >= 2 && clean.length % 2 === 0;
};

/** A text-layer decode is only accepted when its output reads as text (or is a gzip stream to peel next). */
function plausibleOutput(out: Uint8Array): boolean {
  if (out.length === 0) return false;
  if (out[0] === 0x1f && out[1] === 0x8b) return true;
  const text = utf8Decode(out);
  if (text.includes('�')) return false;
  let printable = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13 || (c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c < 0xa0))) printable++;
  }
  return printable / [...text].length >= 0.95;
}
const TEXT_LAYERS = new Set<CodecId>(['hex', 'base64', 'base64url']);

/**
 * Burp-style "smart decode": peels one layer by trying likely decoders in order and returning the first that both
 * succeeds and changes the input. Null when nothing applies (so the caller can stop an auto-decode loop).
 */
export async function smartDecode(bytes: Uint8Array): Promise<{ codec: CodecId; bytes: Uint8Array } | null> {
  const text = utf8Decode(bytes);
  for (const id of SMART_ORDER) {
    if (id === 'url' && !/%[0-9a-fA-F]{2}/.test(text)) continue;
    if (id === 'html' && !/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/.test(text)) continue;
    if (id === 'base64' && !looksLikeBase64(text)) continue;
    if (id === 'base64url' && !looksLikeBase64Url(text)) continue;
    if (id === 'hex' && !looksLikeHex(text)) continue;
    if (id === 'gzip' && !(bytes[0] === 0x1f && bytes[1] === 0x8b)) continue;
    try {
      const out = await BY_ID.get(id)!.decode(bytes);
      if (TEXT_LAYERS.has(id) && !plausibleOutput(out)) continue;
      if (out.length !== bytes.length || out.some((b, i) => b !== bytes[i])) return { codec: id, bytes: out };
    } catch {
      // Try the next candidate decoder.
    }
  }
  return null;
}
