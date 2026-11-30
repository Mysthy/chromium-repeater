import { deepFreeze } from './freeze';

export interface ScopeRule {
  enabled: boolean;
  protocol: 'any' | 'http' | 'https';
  host: string;
  port?: number;
  pathPrefix?: string;
}
export interface Scope {
  include: ScopeRule[];
  exclude: ScopeRule[];
}
/** Deeply frozen: copy it (or use mergeSettings) before modifying. */
export const EMPTY_SCOPE: Scope = deepFreeze({ include: [], exclude: [] });

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
// A ws(s) URL is covered by the rules for its http(s) counterpart, because the handshake is an HTTP request.
const SCHEME_FAMILY: Record<string, 'http' | 'https'> = { 'http:': 'http', 'ws:': 'http', 'https:': 'https', 'wss:': 'https' };

const normalizeHost = (host: string) => host.trim().toLowerCase().replace(/\.+$/, '');

function hostMatches(host: string, rawPattern: string): boolean {
  const parts = normalizeHost(rawPattern).split('*');
  if (parts.length === 1) return !!parts[0] && host === parts[0];
  const last = parts.pop()!;
  const first = parts.shift()!;
  if (host.length < first.length + last.length || !host.startsWith(first) || !host.endsWith(last)) return false;
  let position = first.length;
  for (const part of parts) {
    const found = host.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return position <= host.length - last.length;
}

export function inScope(input: URL | string, scope: Scope): boolean {
  let url: URL;
  try { url = new URL(input); } catch { return false; }
  const family = SCHEME_FAMILY[url.protocol];
  // Only web traffic can be in scope: file:, data:, chrome-extension:, about: ... never are.
  if (!family) return false;
  const port = url.port || DEFAULT_PORTS[url.protocol];
  const host = normalizeHost(url.hostname);
  const matches = (rule: ScopeRule) => rule.enabled
    && (rule.protocol === 'any' || family === rule.protocol)
    && (rule.port === undefined || String(rule.port) === port)
    && hostMatches(host, rule.host)
    && url.pathname.startsWith(rule.pathPrefix ?? '');
  return !scope.exclude.some(matches) && (!scope.include.some(r => r.enabled) || scope.include.some(matches));
}
