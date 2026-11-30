import { EMPTY_SCOPE, type Scope, type ScopeRule } from '../core/scope';

export interface Settings {
  scope: Scope;
  bodiesOnlyInScope: boolean;
  bodyMimeAllowlist: string[];
  maxBodyBytes: number;
  bodyBudgetBytes: number;
  maxConcurrentBodyReads: number;
  maxExchanges: number;
  maxBodyStoreBytes: number;
  metadataRetentionDays: number;
  cdpMaxResourceBufferSize: number;
  cdpMaxTotalBufferSize: number;
  searchMaxBytesPerBody: number;
  searchMaxTotalBytes: number;
  redactExportsByDefault: boolean;
}
const MiB = 1024 * 1024;
export const SETTINGS_STORAGE_KEY = 'settings';
export const DEFAULT_SETTINGS: Settings = {
  scope: EMPTY_SCOPE,
  bodiesOnlyInScope: true,
  bodyMimeAllowlist: [
    'text/*', 'application/json', 'application/*+json', 'application/javascript',
    'application/xml', 'application/*+xml', 'application/x-www-form-urlencoded',
    'application/graphql', 'multipart/form-data',
  ],
  maxBodyBytes: 5 * MiB,
  bodyBudgetBytes: 64 * MiB,
  maxConcurrentBodyReads: 2,
  maxExchanges: 50000,
  maxBodyStoreBytes: 512 * MiB,
  metadataRetentionDays: 30,
  cdpMaxResourceBufferSize: 10 * MiB,
  cdpMaxTotalBufferSize: 100 * MiB,
  searchMaxBytesPerBody: MiB,
  searchMaxTotalBytes: 64 * MiB,
  redactExportsByDefault: true,
};

function mimePatternMatches(mime: string, pattern: string): boolean {
  const glob = pattern.trim().toLowerCase();
  if (glob === '*/*' || glob === '*') return true;
  const star = glob.indexOf('*');
  return star < 0 ? glob === mime
    : mime.startsWith(glob.slice(0, star)) && mime.endsWith(glob.slice(star + 1));
}
export function mimeAllowed(mime: string | undefined, list: string[]): boolean {
  const type = mime?.split(';', 1)[0].trim().toLowerCase();
  return !!type && list.some(pattern => mimePatternMatches(type, pattern));
}
function readRules(rules: unknown): ScopeRule[] {
  if (!Array.isArray(rules)) return [];
  return rules.filter((r): r is ScopeRule => r && typeof r.enabled === 'boolean'
    && ['any', 'http', 'https'].includes(r.protocol) && typeof r.host === 'string' && r.host.trim()
    && (r.port === undefined || (Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535))
    && (r.pathPrefix === undefined || typeof r.pathPrefix === 'string'))
    .map(r => ({ ...r, host: r.host.trim() }));
}
export function mergeSettings(partial: Partial<Settings> | null = {}): Settings {
  const p = partial ?? {};
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    scope: { include: readRules(p.scope?.include), exclude: readRules(p.scope?.exclude) },
    bodyMimeAllowlist: Array.isArray(p.bodyMimeAllowlist)
      ? p.bodyMimeAllowlist.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim().toLowerCase())
      : [...DEFAULT_SETTINGS.bodyMimeAllowlist],
  };
  for (const key of ['bodiesOnlyInScope', 'redactExportsByDefault'] as const) {
    if (typeof p[key] === 'boolean') settings[key] = p[key];
  }
  for (const key of ['maxBodyBytes', 'bodyBudgetBytes', 'maxConcurrentBodyReads', 'maxExchanges',
    'maxBodyStoreBytes', 'metadataRetentionDays', 'cdpMaxResourceBufferSize', 'cdpMaxTotalBufferSize',
    'searchMaxBytesPerBody', 'searchMaxTotalBytes'] as const) {
    const value = p[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      const upper = key.startsWith('cdp') ? 0x7fffffff : Number.MAX_SAFE_INTEGER;
      settings[key] = Math.min(upper, Math.max(1, Math.trunc(value)));
    }
  }
  settings.cdpMaxResourceBufferSize = Math.min(settings.cdpMaxResourceBufferSize, settings.cdpMaxTotalBufferSize);
  return settings;
}
