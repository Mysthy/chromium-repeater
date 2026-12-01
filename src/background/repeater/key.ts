/**
 * The ONE definition of "the same request" for the Repeater: used by the mutex, the webRequest correlator and the
 * declarativeNetRequest condition, so `get` and `GET` (or a URL with and without a fragment) can never be treated
 * as different keys by one component and as the same by another. PURE.
 */

/** new URL().href without the fragment (a fragment is never sent); unparsable input is returned unchanged. */
export function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

export const canonicalMethod = (method: string): string => method.toUpperCase();

export const requestKey = (method: string, url: string): string => canonicalMethod(method) + ' ' + canonicalUrl(url);
