import type { Scope, ScopeRule } from '../../core/scope';

export interface AddHostResult {
  scope: Scope;
  added: boolean;
  rule?: ScopeRule;
  reason?: string;
}

export function extractScopeRuleFromUrl(urlOrHost: string): ScopeRule | null {
  const trimmed = urlOrHost.trim();
  if (!trimmed) return null;

  if (trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!host) return null;
    const port = parsed.port ? Number(parsed.port) : undefined;
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      return null;
    }
    return port !== undefined
      ? { enabled: true, protocol: 'any', host, port }
      : { enabled: true, protocol: 'any', host };
  }

  // Bare hostname or glob (no scheme, spaces, or path separators)
  if (/[\s/?#@:]/.test(trimmed)) return null;
  return { enabled: true, protocol: 'any', host: trimmed.toLowerCase() };
}

function rulesEquivalent(existing: ScopeRule, candidate: ScopeRule): boolean {
  const sameHost = existing.host.trim().toLowerCase() === candidate.host.trim().toLowerCase();
  const samePort = existing.port === candidate.port;
  const samePath = (existing.pathPrefix ?? '') === (candidate.pathPrefix ?? '');
  const protocolCovers = existing.protocol === candidate.protocol || existing.protocol === 'any';
  return sameHost && samePort && samePath && protocolCovers;
}

export function isHostInIncludeRules(scope: Scope, urlOrHost: string): boolean {
  const rule = extractScopeRuleFromUrl(urlOrHost);
  if (!rule) return false;
  return scope.include.some(existing => existing.enabled && rulesEquivalent(existing, rule));
}

export function addHostToScope(scope: Scope, urlOrHost: string): AddHostResult {
  const candidate = extractScopeRuleFromUrl(urlOrHost);
  if (!candidate) {
    return {
      scope,
      added: false,
      reason: 'Only http:// and https:// URLs or valid hostnames can be added to scope.',
    };
  }

  const existingIndex = scope.include.findIndex(existing => rulesEquivalent(existing, candidate));
  if (existingIndex >= 0) {
    const existing = scope.include[existingIndex];
    if (existing.enabled) {
      return {
        scope,
        added: false,
        rule: existing,
        reason: `${candidate.host} is already in scope include rules.`,
      };
    }
    const reenabled: ScopeRule = { ...existing, enabled: true };
    const nextInclude = scope.include.slice();
    nextInclude[existingIndex] = reenabled;
    return {
      scope: { include: nextInclude, exclude: scope.exclude.slice() },
      added: true,
      rule: reenabled,
    };
  }

  return {
    scope: {
      include: [...scope.include, candidate],
      exclude: scope.exclude.slice(),
    },
    added: true,
    rule: candidate,
  };
}
