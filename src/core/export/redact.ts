import type { Header } from '../http/types';

export interface RedactionPolicy { headerNames: string[]; queryParams: string[]; bodyKeys: RegExp[] }
export const DEFAULT_REDACTION: RedactionPolicy = {
  headerNames: ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token'],
  queryParams: ['token', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'key', 'password', 'secret', 'session', 'sessionid', 'sig', 'signature', 'code'],
  bodyKeys: [/pass(word)?|secret|token|api[-_]?key|auth|session|credential/i],
};
const masked = '[REDACTED]';

function maskCookie(pair: string): string {
  const eq = pair.indexOf('=');
  return eq < 0 ? masked : pair.slice(0, eq + 1) + masked;
}
export function redactHeaders(headers: Header[], policy = DEFAULT_REDACTION): Header[] {
  const hidden = new Set(policy.headerNames.map(n => n.toLowerCase()));
  return headers.map(({ name, value }) => {
    const key = name.toLowerCase();
    if (!hidden.has(key)) {
      if (['location', 'referer', 'content-location'].includes(key)) value = redactUrl(value, policy);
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
  const query = url.indexOf('?');
  const hash = url.indexOf('#');
  if (query < 0 || (hash >= 0 && hash < query)) return url;
  const hidden = new Set(policy.queryParams.map(n => n.toLowerCase()));
  const end = hash >= 0 ? hash : url.length;
  return url.slice(0, query + 1) + maskPairs(url.slice(query + 1, end), key => hidden.has(key.toLowerCase())) + url.slice(end);
}
export function redactBody(text: string, mimeType: string, policy = DEFAULT_REDACTION): string {
  const type = mimeType.split(';', 1)[0].trim().toLowerCase();
  const keys = policy.bodyKeys.map(regex => new RegExp(regex.source, regex.flags.replace(/[gy]/g, '')));
  const sensitive = (key: string) => keys.some(regex => regex.test(key));
  if (type === 'application/x-www-form-urlencoded') return maskPairs(text, sensitive);
  if (type.endsWith('/json') || type.endsWith('+json')) {
    try {
      const json: unknown = JSON.parse(text);
      return JSON.stringify(json, (key, value: unknown) => sensitive(key) ? masked : value);
    } catch {
      // An incomplete JSON capture cannot be reliably scrubbed field by field.
      return masked;
    }
  }
  return text;
}
