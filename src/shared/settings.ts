import type { CollaboratorConfig } from '../core/collaborator/types';
import { deepFreeze } from '../core/freeze';
import type { MatchReplacePart, MatchReplacePhase, MatchReplaceRule } from '../core/intercept/rules';
import { EMPTY_SCOPE, type Scope, type ScopeRule } from '../core/scope';

export type LanguageSetting = 'auto' | 'en' | 'ru';

/** Connection to the execution-server companion (§12). Both empty ⇒ the feature stays off. */
export interface ExecServerConfig {
  /** Server origin, e.g. `http://127.0.0.1:8732`. Stored normalized (scheme + host, no path, no trailing slash). */
  url: string;
  /** Bearer token the server printed at startup. */
  token: string;
}

export interface Settings {
  language: LanguageSetting;
  scope: Scope;
  bodiesOnlyInScope: boolean;
  bodyMimeAllowlist: string[];
  /** Match & Replace auto-rules applied silently to intercepted requests/responses (§1B). */
  matchReplaceRules: MatchReplaceRule[];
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
  /** Optional Collaborator / OOB config (§9). Empty fields ⇒ disabled; a real feature needs an external server. */
  collaborator: CollaboratorConfig;
  /**
   * Execution-server (§12) connection: the loopback companion server that runs real tools (sqlmap, …) outside the
   * MV3 sandbox. Empty url/token ⇒ not configured; the Scanner's "Run on server" panel stays disabled. See
   * src/background/execserver/client.ts. The token is the bearer the server prints at startup.
   */
  execServer: ExecServerConfig;
  /**
   * EXPERIMENTAL (§11): enable the raw-transport bridge to a native-messaging host. OFF by default. Raw transport
   * requires a separate native host binary installed outside the Web Store; with the flag on but no host present,
   * the bridge still degrades cleanly to a "not installed" status. See src/background/rawtransport/bridge.ts.
   */
  rawTransportEnabled: boolean;
}
const MiB = 1024 * 1024;
export const SETTINGS_STORAGE_KEY = 'settings';
const GiB = 1024 * MiB;
/** Deeply frozen shared defaults: mergeSettings() returns fresh, mutable copies. */
export const DEFAULT_SETTINGS: Settings = deepFreeze({
  language: 'auto',
  scope: EMPTY_SCOPE,
  bodiesOnlyInScope: true,
  bodyMimeAllowlist: [
    'text/*', 'application/json', 'application/*+json', 'application/javascript',
    'application/xml', 'application/*+xml', 'application/x-www-form-urlencoded',
    'application/graphql', 'multipart/form-data',
  ],
  matchReplaceRules: [],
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
  collaborator: { serverUrl: '', baseDomain: '' },
  execServer: { url: '', token: '' },
  rawTransportEnabled: false,
});

/** Longest accepted execution-server token; a real token is far shorter, this is only a defensive upper bound. */
const MAX_EXEC_TOKEN_LEN = 4096;

/**
 * Validates the execution-server config defensively. The URL is accepted only as an http(s) URL and stored as a bare
 * origin (scheme + host, no path/query/fragment, no trailing slash); anything else becomes ''. The token is trimmed
 * and length-capped; anything non-string becomes ''. Both empty ⇒ the feature stays off.
 */
export function readExecServerConfig(raw: unknown): ExecServerConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<ExecServerConfig>;
  let url = '';
  if (typeof r.url === 'string' && r.url.trim()) {
    try {
      const parsed = new URL(r.url.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = `${parsed.protocol}//${parsed.host}`;
    } catch { /* invalid URL ⇒ leave empty */ }
  }
  let token = '';
  if (typeof r.token === 'string') token = r.token.trim().slice(0, MAX_EXEC_TOKEN_LEN);
  return { url, token };
}

type NumericKey = 'maxBodyBytes' | 'bodyBudgetBytes' | 'maxConcurrentBodyReads' | 'maxExchanges'
  | 'maxBodyStoreBytes' | 'metadataRetentionDays' | 'cdpMaxResourceBufferSize' | 'cdpMaxTotalBufferSize'
  | 'searchMaxBytesPerBody' | 'searchMaxTotalBytes';
/** Inclusive [min, max] for every numeric setting. Out-of-range finite values are clamped. */
export const SETTINGS_BOUNDS: Readonly<Record<NumericKey, readonly [number, number]>> = deepFreeze({
  maxBodyBytes: [1, 512 * MiB],
  bodyBudgetBytes: [1, 16 * GiB],
  maxConcurrentBodyReads: [1, 8],
  maxExchanges: [1, 10_000_000],
  maxBodyStoreBytes: [1, 64 * GiB],
  metadataRetentionDays: [1, 3650],
  // Chrome DevTools Protocol takes these as 32-bit integers.
  cdpMaxResourceBufferSize: [1, 0x7fffffff],
  cdpMaxTotalBufferSize: [1, 0x7fffffff],
  searchMaxBytesPerBody: [1, 512 * MiB],
  searchMaxTotalBytes: [1, 16 * GiB],
} as const);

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
    .map((r): ScopeRule => ({
      enabled: r.enabled, protocol: r.protocol, host: r.host.trim(),
      ...(r.port === undefined ? {} : { port: r.port }),
      ...(r.pathPrefix === undefined ? {} : { pathPrefix: r.pathPrefix }),
    }));
}
const MR_PHASES = new Set<MatchReplacePhase>(['request', 'response']);
const MR_PARTS = new Set<MatchReplacePart>(['method', 'url', 'header', 'body', 'status']);
/** Validates persisted Match & Replace rules, dropping any that are structurally unsound. */
function readMatchReplaceRules(rules: unknown): MatchReplaceRule[] {
  if (!Array.isArray(rules)) return [];
  return rules
    .filter((r): r is MatchReplaceRule => !!r && typeof r === 'object'
      && typeof r.id === 'string' && !!r.id
      && typeof r.enabled === 'boolean'
      && MR_PHASES.has(r.phase) && MR_PARTS.has(r.part)
      && typeof r.match === 'string' && typeof r.replace === 'string'
      && (r.name === undefined || typeof r.name === 'string'))
    .map((r): MatchReplaceRule => ({
      id: r.id, enabled: r.enabled, phase: r.phase, part: r.part, match: r.match, replace: r.replace,
      ...(r.name === undefined ? {} : { name: r.name }),
    }));
}
/**
 * Validates the optional Collaborator config defensively. The server URL is accepted only when it parses as an
 * http(s) URL (stored normalized, without query/fragment); anything else becomes ''. The base domain is accepted
 * only as a plain dotted hostname (lowercased); anything else becomes ''. Both empty ⇒ the feature stays disabled.
 */
export function readCollaboratorConfig(raw: unknown): CollaboratorConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<CollaboratorConfig>;
  let serverUrl = '';
  if (typeof r.serverUrl === 'string' && r.serverUrl.trim()) {
    try {
      const url = new URL(r.serverUrl.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        serverUrl = `${url.protocol}//${url.host}${url.pathname}`.replace(/\/$/, '');
      }
    } catch { /* invalid URL ⇒ leave empty */ }
  }
  let baseDomain = '';
  if (typeof r.baseDomain === 'string') {
    const host = r.baseDomain.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
    if (host && host.length <= 253 && /^(?:[a-z0-9_-]+\.)+[a-z0-9_-]+$/.test(host)) baseDomain = host;
  }
  return { serverUrl, baseDomain };
}

export function mergeSettings(partial: Partial<Settings> | null = {}): Settings {
  const p = partial ?? {};
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    scope: { include: readRules(p.scope?.include), exclude: readRules(p.scope?.exclude) },
    bodyMimeAllowlist: Array.isArray(p.bodyMimeAllowlist)
      ? p.bodyMimeAllowlist.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim().toLowerCase())
      : [...DEFAULT_SETTINGS.bodyMimeAllowlist],
    matchReplaceRules: readMatchReplaceRules(p.matchReplaceRules),
    collaborator: readCollaboratorConfig(p.collaborator),
    execServer: readExecServerConfig(p.execServer),
  };
  if (p.language === 'auto' || p.language === 'en' || p.language === 'ru') {
    settings.language = p.language;
  }
  for (const key of ['bodiesOnlyInScope', 'redactExportsByDefault', 'rawTransportEnabled'] as const) {
    if (typeof p[key] === 'boolean') settings[key] = p[key];
  }
  for (const key of Object.keys(SETTINGS_BOUNDS) as NumericKey[]) {
    const value = p[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      const [min, max] = SETTINGS_BOUNDS[key];
      settings[key] = Math.min(max, Math.max(min, Math.trunc(value)));
    }
  }
  // Cross-field constraints: a single item can never be larger than its total budget.
  settings.maxBodyBytes = Math.min(settings.maxBodyBytes, settings.bodyBudgetBytes);
  settings.searchMaxBytesPerBody = Math.min(settings.searchMaxBytesPerBody, settings.searchMaxTotalBytes);
  settings.cdpMaxResourceBufferSize = Math.min(settings.cdpMaxResourceBufferSize, settings.cdpMaxTotalBufferSize);
  return settings;
}
