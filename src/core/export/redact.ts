import type { Header } from '../http/types';

export interface RedactionPolicy { headerNames: string[]; queryParams: string[]; bodyKeys: RegExp[] }
export const DEFAULT_REDACTION: RedactionPolicy = {
  headerNames: ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token'],
  queryParams: ['token', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'key', 'password', 'secret', 'session', 'sessionid', 'sig', 'signature', 'code'],
  bodyKeys: [/pass(word)?|secret|token|api[-_]?key|auth|session|credential/i],
};
const masked = '[REDACTED]';
// Header fields whose value is a URL or request target and therefore may carry credentials in the query.
// ":path" is the HTTP/2 and HTTP/3 pseudo-header for the request target.
const urlHeaders = new Set(['location', 'referer', 'content-location', ':path']);

function maskCookie(pair: string): string {
  const eq = pair.indexOf('=');
  return eq < 0 ? masked : pair.slice(0, eq + 1) + masked;
}
export function redactHeaders(headers: Header[], policy = DEFAULT_REDACTION): Header[] {
  const hidden = new Set(policy.headerNames.map(n => n.toLowerCase()));
  return headers.map(({ name, value }) => {
    const key = name.toLowerCase();
    if (!hidden.has(key)) {
      if (urlHeaders.has(key)) value = redactUrl(value, policy);
      return { name, value };
    }
    if (key === 'cookie') return { name, value: value.split(';').map(maskCookie).join(';') };
    if (key === 'set-cookie') {
      const cookies = value.split(/\r?\n/).map(cookie => {
        const semi = cookie.indexOf(';');
        return semi < 0 ? maskCookie(cookie) : maskCookie(cookie.slice(0, semi)) + cookie.slice(semi);
      });
      return { name, value: cookies.join('\n') };
    }
    return { name, value: masked };
  });
}
function decodedKey(raw: string): string {
  try { return decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { return raw; }
}
function maskPairs(raw: string, sensitive: (key: string) => boolean): string {
  return raw.split('&').map(pair => {
    const eq = pair.indexOf('=');
    if (eq < 0 || !sensitive(decodedKey(pair.slice(0, eq)))) return pair;
    return pair.slice(0, eq + 1) + encodeURIComponent(masked);
  }).join('&');
}
export function redactUrl(input: string, policy = DEFAULT_REDACTION): string {
  const url = input.replace(/^((?:[a-z][\w+.-]*:)?\/\/)([^/?#]*@)/i, (_, scheme: string, info: string) =>
    scheme + encodeURIComponent(masked) + (info.includes(':') ? ':' + encodeURIComponent(masked) : '') + '@');
  const hidden = new Set(policy.queryParams.map(n => n.toLowerCase()));
  const sensitive = (key: string) => hidden.has(key.toLowerCase());
  const hash = url.indexOf('#');
  let base = hash >= 0 ? url.slice(0, hash) : url;
  let fragment = hash >= 0 ? url.slice(hash + 1) : undefined;
  const query = base.indexOf('?');
  if (query >= 0) base = base.slice(0, query + 1) + maskPairs(base.slice(query + 1), sensitive);
  if (fragment !== undefined) {
    // OAuth implicit-flow tokens travel in the fragment as k=v&k=v (optionally after a "route?" prefix).
    const mark = fragment.indexOf('?');
    if (mark >= 0) fragment = fragment.slice(0, mark + 1) + maskPairs(fragment.slice(mark + 1), sensitive);
    else if (fragment.includes('=')) fragment = maskPairs(fragment, sensitive);
  }
  return fragment === undefined ? base : base + '#' + fragment;
}
/** Redacts URLs (and path-and-query targets) embedded in free text such as an error message. */
export function redactUrlsInText(text: string, policy = DEFAULT_REDACTION): string {
  const redactToken = (match: string) => {
    const trail = /[.,;:!?)\]}>]+$/.exec(match)?.[0] ?? '';
    return redactUrl(trail ? match.slice(0, -trail.length) : match, policy) + trail;
  };
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi, redactToken)
    .replace(/(?<![\w/:.])\/[^\s"'<>`?#]*[?#][^\s"'<>`]+/g, redactToken);
}

// Keys are URL-safe tokens and values never contain markup characters or whitespace, so HTML, XML and prose do not match.
const formLike = /^[\w.%+\-[\]]+=[^\s&<>"{}]*(?:&[\w.%+\-[\]]+(?:=[^\s&<>"{}]*)?)*$/;
function redactJsonValue(text: string, sensitive: (key: string) => boolean): string {
  const json: unknown = JSON.parse(text);
  return JSON.stringify(json, (key, value: unknown) => sensitive(key) ? masked : value);
}
export function redactBody(text: string, mimeType: string, policy = DEFAULT_REDACTION): string {
  const type = mimeType.split(';', 1)[0].trim().toLowerCase();
  const keys = policy.bodyKeys.map(regex => new RegExp(regex.source, regex.flags.replace(/[gy]/g, '')));
  const sensitive = (key: string) => keys.some(regex => regex.test(key));
  if (type === 'application/x-www-form-urlencoded') return maskPairs(text, sensitive);
  if (type.endsWith('/json') || type.endsWith('+json')) {
    try {
      return redactJsonValue(text, sensitive);
    } catch {
      // An incomplete JSON capture cannot be reliably scrubbed field by field.
      return masked;
    }
  }
  // Missing, unknown or text/plain MIME types are common for API bodies: sniff the content instead.
  const trimmed = text.trim();
  if (/^[{[]/.test(trimmed)) {
    try {
      return redactJsonValue(text, sensitive);
    } catch {
      const keyPattern = /"((?:[^"\\]|\\.)*)"\s*:/g;
      for (let match = keyPattern.exec(trimmed); match; match = keyPattern.exec(trimmed)) {
        let key = match[1];
        try { key = JSON.parse('"' + match[1] + '"') as string; } catch { /* keep the raw key */ }
        if (sensitive(key)) return masked;
      }
      return text;
    }
  }
  if (formLike.test(trimmed)) {
    const start = text.indexOf(trimmed);
    return text.slice(0, start) + maskPairs(trimmed, sensitive) + text.slice(start + trimmed.length);
  }
  return text;
}
