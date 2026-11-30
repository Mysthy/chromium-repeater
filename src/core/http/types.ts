export interface Header {
  name: string;
  value: string;
}
/**
 * Internal byte-exactness record. It is an ordinary enumerable field so it survives object spread,
 * structuredClone (IndexedDB, postMessage). `head` holds the original start line + headers + blank line
 * bytes; `fingerprint` binds them to the parsed start line, headers and a digest of the body.
 * When the fingerprint no longer matches, serialization falls back to canonical form.
 */
export interface WireInfo {
  head: Uint8Array;
  fingerprint: string;
}
export interface RawRequest {
  method: string;
  target: string;
  version: string;
  headers: Header[];
  body: Uint8Array;
  _wire?: WireInfo;
}
export interface RawResponse {
  version: string;
  status: number;
  reason: string;
  headers: Header[];
  body: Uint8Array;
  _wire?: WireInfo;
}
export type ParseResult<T> = { ok: true; value: T; warnings: string[] } | { ok: false; error: string };
