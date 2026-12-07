/**
 * PURE narrow active scanner (§10B). Two halves, both free of chrome.*, DOM, network and I/O:
 *
 *  1. PROBE GENERATOR — given a base request and its injection points, mints a small set of crafted requests, each
 *     carrying a unique marker token. Three narrow families: reflected-XSS (marker wrapped in angle brackets), error
 *     -based SQLi (a stray quote), and open-redirect (an external URL on a marker host) only on redirect-ish params.
 *  2. RESPONSE ANALYZER — given one probe and the response it drew back, returns `Finding[]` (reusing passive.ts's
 *     `Finding` / `Severity`). The unique marker makes every signal traceable and keeps false positives low: a hit is
 *     only reported when the probe's own marker is what came back.
 *
 * The network send itself happens in the background transport; nothing here reaches outside this module.
 */
import type { Header } from '../http/types';
import type { Finding } from './passive';

export type ProbeKind = 'reflected-xss' | 'error-sqli' | 'open-redirect';

/** Where the whole active scanner starts from: one base request, described structurally. `url` is absolute http(s). */
export interface ActiveBaseRequest {
  method: string;
  url: string;
  headers: readonly Header[];
  /** Decoded text body (may be application/x-www-form-urlencoded). Omitted when there is none. */
  body?: string;
}

/** A single place a payload can be injected: a query-string value or a urlencoded body value. */
export interface InjectionPoint {
  location: 'query' | 'body';
  name: string;
  /** The parameter's baseline value, used as the prefix for payloads that append to it (SQLi). */
  value: string;
}

/** One crafted request ready to send, plus the metadata the analyzer needs to read its response. */
export interface Probe {
  id: string;
  kind: ProbeKind;
  /** Unique token that appears in this probe's payload; the analyzer looks for exactly this token coming back. */
  marker: string;
  point: InjectionPoint;
  request: ActiveBaseRequest;
}

/** The response as the analyzer sees it: status, headers, and a decoded (caller-capped) body. */
export interface ProbeResponse {
  status: number;
  headers: readonly Header[];
  body: string;
}

/** A passive `Finding` plus where the active probe that raised it was aimed. */
export interface ActiveFinding extends Finding {
  kind: ProbeKind;
  method: string;
  url: string;
}

export interface GenerateOptions {
  /** A unique token from the (impure) caller; markers are derived from it so probes never collide across scans. */
  token: string;
  /** Hard cap on the number of probes produced (default 200). */
  maxProbes?: number;
}

const DEFAULT_MAX_PROBES = 200;
const PROBE_KINDS: readonly ProbeKind[] = ['reflected-xss', 'error-sqli', 'open-redirect'];
/** The external host (reserved by RFC 2606 / RFC 6761) used to prove an open redirect; no request ever reaches it. */
const REDIRECT_HOST_SUFFIX = '.example.net';

/** Parameter names that commonly carry a redirect destination; only these get open-redirect probes. */
const REDIRECT_PARAMS = new Set([
  'url', 'uri', 'redirect', 'redirect_uri', 'redirect_url', 'redirecturl', 'redir', 'return', 'returnurl',
  'return_url', 'returnto', 'return_to', 'next', 'dest', 'destination', 'continue', 'goto', 'go', 'target',
  'out', 'to', 'u', 'link', 'forward', 'callback', 'checkout_url',
]);

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

// Database-engine error signatures that leak into a response body when a stray quote breaks a SQL statement. Kept
// distinct from passive.ts's generic framework signatures: these are the ones an injected quote specifically trips.
const SQL_ERROR_SIGNATURES = [
  'You have an error in your SQL syntax', 'SQLSTATE', 'ORA-0', 'ORA-00933', 'ORA-01756', 'PG::',
  'PostgreSQL query failed', 'pg_query', 'Npgsql', 'org.postgresql', 'Microsoft OLE DB Provider for SQL Server',
  'Microsoft SQL Native Client', 'Unclosed quotation mark after the character string',
  'quoted string not properly terminated', 'SQLiteException', 'SQLite3::', 'sqlite3.OperationalError',
  'mysql_fetch', 'Warning: mysql', 'MySqlException', 'com.mysql.jdbc', 'System.Data.SqlClient',
  'SQLServerException', 'ODBC SQL Server Driver', 'syntax error at or near',
];

const truncate = (s: string, n = 120): string => (s.length > n ? s.slice(0, n) + '…' : s);
const headerValue = (headers: readonly Header[], name: string): string | undefined =>
  headers.find(h => h.name.toLowerCase() === name)?.value;

/** A DNS-label-safe, lowercase marker so it survives both an HTML reflection and use as a subdomain. */
function mintMarker(token: string, index: number): string {
  const base = token.toLowerCase().replace(/[^a-z0-9]/g, '') || 'm';
  return base + index.toString(36);
}

const isRedirectParam = (name: string): boolean => REDIRECT_PARAMS.has(name.toLowerCase());

/** The payload for one probe kind: baseline value plus the family's injection, carrying `marker` where it helps. */
function payloadFor(kind: ProbeKind, baseValue: string, marker: string): string {
  switch (kind) {
    // A break-out sequence that is only dangerous if reflected unescaped; <marker> is what the analyzer hunts for.
    case 'reflected-xss': return `'"><${marker}>`;
    // A single quote breaks an unparameterized string literal; the DB error signature is the tell.
    case 'error-sqli': return baseValue + "'";
    // An absolute URL on a unique external host; a Location pointing there is an unambiguous open redirect.
    case 'open-redirect': return 'https://' + marker + REDIRECT_HOST_SUFFIX + '/';
  }
}

/** Replaces the first `name=value` pair's value in a `&`-joined urlencoded body, leaving the rest byte-for-byte. */
function replaceBodyParam(body: string, name: string, payload: string): string {
  let replaced = false;
  return body.split('&').map(pair => {
    if (replaced) return pair;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    let decoded = key;
    try { decoded = decodeURIComponent(key.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    if (decoded !== name) return pair;
    replaced = true;
    return key + '=' + encodeURIComponent(payload);
  }).join('&');
}

/** Builds the crafted request that carries `payload` at `point`, leaving every other part of the base untouched. */
function inject(base: ActiveBaseRequest, point: InjectionPoint, payload: string): ActiveBaseRequest {
  if (point.location === 'query') {
    const url = new URL(base.url);
    url.searchParams.set(point.name, payload);
    return { ...base, url: url.toString() };
  }
  return { ...base, body: replaceBodyParam(base.body ?? '', point.name, payload) };
}

/**
 * Finds the places a base request can be probed: every query-string parameter, and — when the body is a single-line
 * `application/x-www-form-urlencoded`-looking string — every body parameter. Duplicate names collapse to one point.
 */
export function deriveInjectionPoints(base: ActiveBaseRequest): InjectionPoint[] {
  const points: InjectionPoint[] = [];
  const seen = new Set<string>();
  const add = (location: 'query' | 'body', name: string, value: string) => {
    const key = location + '\0' + name;
    if (!name || seen.has(key)) return;
    seen.add(key);
    points.push({ location, name, value });
  };
  try {
    for (const [name, value] of new URL(base.url).searchParams) add('query', name, value);
  } catch { /* an unparseable URL yields no query points */ }
  const body = base.body?.trim();
  if (body && !/[\r\n]/.test(body) && /^[^=&\s]+=/.test(body)) {
    for (const pair of body.split('&')) {
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      let name = pair.slice(0, eq);
      let value = pair.slice(eq + 1);
      try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch { /* keep raw */ }
      try { value = decodeURIComponent(value.replace(/\+/g, ' ')); } catch { /* keep raw */ }
      add('body', name, value);
    }
  }
  return points;
}

/**
 * Expands a base request into a small, capped set of probes: for each injection point, one probe per applicable
 * family (open-redirect only on redirect-ish parameter names). Each probe gets a unique marker derived from `token`.
 */
export function generateProbes(
  base: ActiveBaseRequest, points: readonly InjectionPoint[], options: GenerateOptions,
): Probe[] {
  const max = options.maxProbes ?? DEFAULT_MAX_PROBES;
  const probes: Probe[] = [];
  let counter = 0;
  for (const point of points) {
    for (const kind of PROBE_KINDS) {
      if (probes.length >= max) return probes;
      if (kind === 'open-redirect' && !isRedirectParam(point.name)) continue;
      const marker = mintMarker(options.token, counter++);
      const request = inject(base, point, payloadFor(kind, point.value, marker));
      probes.push({ id: marker, kind, marker, point, request });
    }
  }
  return probes;
}

/**
 * Reads one probe's response and returns any finding it proves. A signal is only raised when the probe's own unique
 * marker is what came back, so two probes never cross-trigger and reflections of unrelated content are ignored.
 */
export function analyzeProbeResponse(probe: Probe, response: ProbeResponse, baseline?: ProbeResponse): Finding[] {
  const name = probe.point.name;
  switch (probe.kind) {
    case 'reflected-xss': {
      if (response.body.includes('<' + probe.marker + '>')) {
        return [{ ruleId: 'active-xss', severity: 'high', marker: 'xss-unescaped', evidence: name }];
      }
      if (response.body.includes(probe.marker)) {
        return [{ ruleId: 'active-xss', severity: 'low', marker: 'xss-reflected', evidence: name }];
      }
      return [];
    }
    case 'error-sqli': {
      // A signature the unmodified (baseline) response already contains is page content, not an injected error.
      const signature = SQL_ERROR_SIGNATURES.find(sig => response.body.includes(sig) && !baseline?.body.includes(sig));
      return signature
        ? [{ ruleId: 'active-sqli', severity: 'high', marker: 'sqli-error', evidence: truncate(name + ' · ' + signature) }]
        : [];
    }
    case 'open-redirect': {
      if (!REDIRECT_STATUS.has(response.status)) return [];
      const location = headerValue(response.headers, 'location') ?? '';
      const markerHost = probe.marker + REDIRECT_HOST_SUFFIX;
      return location.includes(markerHost)
        ? [{ ruleId: 'active-open-redirect', severity: 'high', marker: 'redirect-location', evidence: name }]
        : [];
    }
  }
}
