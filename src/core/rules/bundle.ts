/**
 * PURE user-rules registry (Burp parity gap §12A — "extensibility" without running foreign code).
 *
 * The extension's user-editable rules — today the Intercept Match & Replace rules (§1B), and later the
 * Intruder payload-processing rules (§7B) — are the realistic analogue of a BApp: declarative regex/replace
 * rules, no sandboxed scripting. This module is the single serialisation boundary for them: one versioned,
 * JSON-shaped bundle that the UI exports to a file and imports back, so rule sets are shareable and portable.
 *
 * Everything here is deterministic and dependency-free (no chrome.*, no DOM, no Date/random): the caller
 * passes `now` in, and id de-duplication on merge is a deterministic suffix, so the whole module is unit
 * tested. Import is validated strictly — a malformed bundle is rejected whole rather than silently coerced,
 * except that a missing `enabled` defaults to `true` and a missing optional `name` is dropped.
 */
import type { MatchReplacePart, MatchReplacePhase, MatchReplaceRule } from '../intercept/rules';

/** Marks the file as ours so an unrelated JSON cannot be imported by accident. */
export const RULE_BUNDLE_KIND = 'chromium-repeater/user-rules';
/** Bump only on a breaking shape change; `parseBundle` refuses versions it does not know. */
export const RULE_BUNDLE_VERSION = 1;

/** A portable set of user rules. `matchReplace` is the only section today; more may be added at the same version-gate. */
export interface UserRulesBundle {
  kind: typeof RULE_BUNDLE_KIND;
  version: number;
  /** Epoch ms the bundle was built, for human reference only; never trusted on import. */
  exportedAt?: number;
  matchReplace: MatchReplaceRule[];
}

const PHASES: ReadonlySet<string> = new Set<MatchReplacePhase>(['request', 'response']);
const PARTS: ReadonlySet<string> = new Set<MatchReplacePart>(['method', 'url', 'header', 'body', 'status']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates and normalises one rule from untrusted JSON. Returns the clean rule or an error string naming the
 * offending field. `enabled` defaults to FALSE when absent (an imported rule must be reviewed before it can rewrite
 * traffic); `name` is kept only when it is a string.
 */
function coerceRule(value: unknown, where: string): { ok: true; rule: MatchReplaceRule } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: `${where}: not an object` };
  const { id, enabled, name, phase, part, match, replace } = value;
  if (typeof id !== 'string' || id === '') return { ok: false, error: `${where}: missing id` };
  if (typeof phase !== 'string' || !PHASES.has(phase)) return { ok: false, error: `${where}: bad phase` };
  if (typeof part !== 'string' || !PARTS.has(part)) return { ok: false, error: `${where}: bad part` };
  if (typeof match !== 'string') return { ok: false, error: `${where}: match must be a string` };
  if (typeof replace !== 'string') return { ok: false, error: `${where}: replace must be a string` };
  if (enabled !== undefined && typeof enabled !== 'boolean') return { ok: false, error: `${where}: enabled must be a boolean` };
  if (name !== undefined && typeof name !== 'string') return { ok: false, error: `${where}: name must be a string` };
  const rule: MatchReplaceRule = {
    id,
    enabled: enabled === true,
    phase: phase as MatchReplacePhase,
    part: part as MatchReplacePart,
    match,
    replace,
    ...(typeof name === 'string' ? { name } : {}),
  };
  return { ok: true, rule };
}

/** True when `value` is a structurally valid Match & Replace rule (exported for reuse in settings validation/tests). */
export function isMatchReplaceRule(value: unknown): value is MatchReplaceRule {
  return coerceRule(value, 'rule').ok;
}

/** Wraps a rule list in a fresh bundle. `now` is stamped as `exportedAt` (pass Date.now() from the UI). */
export function buildBundle(matchReplace: readonly MatchReplaceRule[], now?: number): UserRulesBundle {
  return {
    kind: RULE_BUNDLE_KIND,
    version: RULE_BUNDLE_VERSION,
    ...(now !== undefined ? { exportedAt: now } : {}),
    matchReplace: matchReplace.map(r => ({ ...r })),
  };
}

/** Pretty-prints a bundle to the text written to a .json file. */
export function serializeBundle(bundle: UserRulesBundle): string {
  return JSON.stringify(bundle, null, 2) + '\n';
}

/**
 * Parses and validates the text of an exported bundle. Rejects anything that is not our kind/version or whose
 * rules are malformed, with a single human-readable error — the UI shows it verbatim.
 */
export function parseBundle(text: string): { ok: true; bundle: UserRulesBundle } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'not valid JSON' };
  }
  if (!isRecord(raw)) return { ok: false, error: 'not a rules bundle' };
  if (raw.kind !== RULE_BUNDLE_KIND) return { ok: false, error: 'not a chromium-repeater rules file' };
  if (raw.version !== RULE_BUNDLE_VERSION) return { ok: false, error: `unsupported version ${String(raw.version)}` };
  if (!Array.isArray(raw.matchReplace)) return { ok: false, error: 'matchReplace must be an array' };
  const matchReplace: MatchReplaceRule[] = [];
  for (let i = 0; i < raw.matchReplace.length; i++) {
    const result = coerceRule(raw.matchReplace[i], `matchReplace[${i}]`);
    if (!result.ok) return { ok: false, error: result.error };
    matchReplace.push(result.rule);
  }
  const bundle: UserRulesBundle = {
    kind: RULE_BUNDLE_KIND,
    version: RULE_BUNDLE_VERSION,
    matchReplace,
    ...(typeof raw.exportedAt === 'number' ? { exportedAt: raw.exportedAt } : {}),
  };
  return { ok: true, bundle };
}

/**
 * Combines imported rules with the existing set. `replace` swaps the list out; `append` adds the imported rules
 * after the existing ones. Any id that would collide (with an existing rule or an earlier imported one) is made
 * unique with a deterministic `#n` suffix, so the UI's keys stay unique without needing a random id source here.
 */
export function mergeMatchReplace(
  existing: readonly MatchReplaceRule[],
  incoming: readonly MatchReplaceRule[],
  mode: 'replace' | 'append',
): MatchReplaceRule[] {
  const base = mode === 'replace' ? [] : existing.map(r => ({ ...r }));
  const used = new Set(base.map(r => r.id));
  for (const rule of incoming) {
    let id = rule.id;
    for (let n = 2; used.has(id); n++) id = `${rule.id}#${n}`;
    used.add(id);
    base.push({ ...rule, id });
  }
  return base;
}
