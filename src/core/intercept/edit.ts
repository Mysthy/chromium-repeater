/**
 * Pure mapping between a paused CDP Fetch request and an editable raw HTTP message, and back to the
 * Fetch.continueRequest parameters. No chrome.*; the service worker feeds it the paused request and the
 * (possibly edited) text the user forwards. Canonical serialization (http/serialize.ts) is the injection
 * boundary: a CR, LF or NUL in an edited field can never smuggle an extra header or a second request.
 */
import { base64Decode, base64Encode, utf8Decode } from '../bytes';
import { buildRawRequest, parseRequest, requestUrl } from '../http/parse';
import { serializeRequest } from '../http/serialize';
import type { Header } from '../http/types';

export interface PausedHttp {
  method: string;
  url: string;
  headers: Header[];
  /** Request post data, base64 as CDP delivers it (undefined when there is none). */
  postDataB64?: string;
}

/** Fetch.continueRequest parameters (minus requestId, which the service adds). */
export interface ContinueParams {
  url: string;
  method: string;
  headers: { name: string; value: string }[];
  postData?: string;
}

/** Renders a paused request as an editable raw HTTP/1.1 message (origin-form target, Host from the URL). */
export function renderPausedRaw(p: PausedHttp): string {
  const body = p.postDataB64 ? base64Decode(p.postDataB64) : new Uint8Array();
  const req = buildRawRequest({ method: p.method || 'GET', url: p.url, headers: p.headers, body });
  return utf8Decode(serializeRequest(req));
}

export type BuildResult = { ok: true; params: ContinueParams } | { ok: false; error: string };

/**
 * Parses the forwarded raw message into Fetch.continueRequest parameters. `url` is always set (absolute,
 * from the request line or the Host header) so edits to the path, query or Host take effect; the parsed
 * headers replace the paused set; a non-empty body becomes base64 postData. `scheme` is the paused
 * request's scheme, used when the edited target is origin-form. Returns an error instead of throwing.
 */
export function buildContinueParams(raw: string, opts: { scheme: 'http' | 'https' }): BuildResult {
  const parsed = parseRequest(raw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const req = parsed.value;
  let url: URL;
  try {
    url = requestUrl(req, { scheme: opts.scheme });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const headers = req.headers.filter(h => h.name.trim() !== '').map(h => ({ name: h.name, value: h.value }));
  const params: ContinueParams = { url: url.toString(), method: req.method, headers };
  if (req.body.length) params.postData = base64Encode(req.body);
  return { ok: true, params };
}
