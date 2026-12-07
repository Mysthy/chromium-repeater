/**
 * PURE payload processing rules for Intruder. Each rule transforms a payload string; the pipeline runs them in
 * order. A `skip-if` rule can drop the payload (the pipeline returns null and the engine skips that request).
 * Everything here is synchronous and deterministic. Hashing needs crypto.subtle, so it is a separate async helper
 * (hashPayload) rather than a rule, keeping this module chrome-free and unit-testable.
 */
import { unsafeRegexReason } from '../regex-guard';
import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../bytes';

export type ProcessingRule =
  | { kind: 'prefix'; text: string }
  | { kind: 'suffix'; text: string }
  | { kind: 'match-replace'; pattern: string; replacement: string; flags?: string }
  | { kind: 'substring'; start: number; end?: number }
  | { kind: 'reverse' }
  | { kind: 'case'; mode: 'lower' | 'upper' }
  | { kind: 'encode'; encoding: Encoding }
  | { kind: 'decode'; encoding: 'url' | 'base64' | 'hex' }
  | { kind: 'skip-if'; pattern: string; flags?: string };

export type Encoding = 'url' | 'url-all' | 'html' | 'base64' | 'hex';

/** Runs the rules in order. Returns null as soon as a `skip-if` rule matches (the payload is dropped). */
export function applyRules(payload: string, rules: readonly ProcessingRule[]): string | null {
  let value = payload;
  for (const rule of rules) {
    switch (rule.kind) {
      case 'prefix': value = rule.text + value; break;
      case 'suffix': value = value + rule.text; break;
      case 'reverse': value = [...value].reverse().join(''); break;
      case 'case': value = rule.mode === 'lower' ? value.toLowerCase() : value.toUpperCase(); break;
      case 'substring': value = value.slice(Math.max(0, rule.start), rule.end); break;
      case 'match-replace': value = value.replace(safeRegex(rule.pattern, globalize(rule.flags)), rule.replacement); break;
      case 'encode': value = encode(value, rule.encoding); break;
      case 'decode': value = decode(value, rule.encoding); break;
      case 'skip-if': if (safeRegex(rule.pattern, rule.flags).test(value)) return null; break;
    }
  }
  return value;
}

/** A regex built from user text; an invalid pattern is treated as a literal so a bad rule never throws mid-attack. */
function safeRegex(pattern: string, flags?: string): RegExp {
  try {
    // A ReDoS-prone pattern is treated as a literal, like an invalid one.
    if (unsafeRegexReason(pattern)) throw new Error('unsafe');
    return new RegExp(pattern, flags);
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  }
}
const globalize = (flags?: string): string => (flags && flags.includes('g') ? flags : (flags ?? '') + 'g');

export function encode(value: string, encoding: Encoding): string {
  switch (encoding) {
    case 'url': return encodeURIComponent(value);
    case 'url-all': return [...utf8Encode(value)].map(b => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
    case 'base64': return base64Encode(utf8Encode(value));
    case 'hex': return [...utf8Encode(value)].map(b => b.toString(16).padStart(2, '0')).join('');
    case 'html': return value.replace(/[&<>"'`]/g, ch => HTML_ENTITIES[ch]);
  }
}
const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;',
};

export function decode(value: string, encoding: 'url' | 'base64' | 'hex'): string {
  try {
    switch (encoding) {
      case 'url': return decodeURIComponent(value);
      case 'base64': return utf8Decode(base64Decode(value));
      case 'hex': {
        const clean = value.replace(/\s+/g, '');
        if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) return value;
        const bytes = new Uint8Array(clean.length / 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        return utf8Decode(bytes);
      }
    }
  } catch {
    // A malformed value is left unchanged rather than aborting the whole attack.
    return value;
  }
}

export type HashAlgorithm = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';
/** Hex digest of `value` with Web Crypto. Async because crypto.subtle is; kept out of the sync rule pipeline. */
export async function hashPayload(value: string, algorithm: HashAlgorithm): Promise<string> {
  const digest = await crypto.subtle.digest(algorithm, utf8Encode(value) as unknown as BufferSource);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
