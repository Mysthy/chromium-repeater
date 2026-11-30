export interface Header {
  name: string;
  value: string;
}
export interface RawRequest {
  method: string;
  target: string;
  version: string;
  headers: Header[];
  body: Uint8Array;
}
export interface RawResponse {
  version: string;
  status: number;
  reason: string;
  headers: Header[];
  body: Uint8Array;
}
export type ParseResult<T> = { ok: true; value: T; warnings: string[] } | { ok: false; error: string };
