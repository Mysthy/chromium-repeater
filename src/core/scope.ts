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
export const EMPTY_SCOPE: Scope = { include: [], exclude: [] };

function hostMatches(host: string, pattern: string): boolean {
  const parts = pattern.toLowerCase().split('*');
  if (parts.length === 1) return host === parts[0];
  const last = parts.pop()!;
  const first = parts.shift()!;
  if (!host.startsWith(first) || !host.endsWith(last)) return false;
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
  const port = url.port || ({ 'https:': '443', 'http:': '80' } as Record<string, string>)[url.protocol];
  const matches = (rule: ScopeRule) => rule.enabled
    && (rule.protocol === 'any' || url.protocol === rule.protocol + ':')
    && (rule.port === undefined || String(rule.port) === port)
    && hostMatches(url.hostname.toLowerCase(), rule.host)
    && url.pathname.startsWith(rule.pathPrefix ?? '');
  return !scope.exclude.some(matches) && (!scope.include.some(r => r.enabled) || scope.include.some(matches));
}
