/**
 * Guards for user-supplied regular expressions that run synchronously on the service worker thread (Match & Replace,
 * Intruder grep and processing rules). JavaScript has no regex timeout, so one catastrophic pattern such as `(a+)+$`
 * would freeze the worker and every intercepted tab. This is a conservative static check, not a proof: it refuses
 * over-long patterns, quantified groups that themselves contain a quantifier (nested quantifiers), and quantified
 * backreferences, which are the classic exponential-backtracking shapes. PURE.
 */

/** Longest accepted pattern source. */
export const MAX_REGEX_SOURCE = 1024;
/** Longest text a guarded regex is run over; callers skip (or truncate) larger inputs. */
export const MAX_REGEX_INPUT = 2 * 1024 * 1024;

/** Why a pattern was refused, or null when it is acceptable. Does not check that it compiles. */
export function unsafeRegexReason(source: string): string | null {
  if (source.length > MAX_REGEX_SOURCE) return `pattern longer than ${MAX_REGEX_SOURCE} characters`;
  // Walk the pattern tracking, per open group, whether its body contains a quantifier.
  const stack: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1];
      // \1..\9 or \k<name> backreference followed by a quantifier
      if (next !== undefined && /[1-9k]/.test(next)) {
        let j = i + 2;
        if (next === 'k' && source[j] === '<') { while (j < source.length && source[j] !== '>') j++; j++; }
        else while (j < source.length && /\d/.test(source[j])) j++;
        if (isQuantifierAt(source, j) && !inClass) return 'quantified backreference';
      }
      i++;
      continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { stack.push(false); continue; }
    if (ch === ')') {
      const hadQuantifier = stack.pop() ?? false;
      if (hadQuantifier && isQuantifierAt(source, i + 1)) return 'nested quantifier (catastrophic backtracking)';
      // A group that contains a quantifier makes its enclosing group "quantified inside" too.
      if (hadQuantifier && stack.length) stack[stack.length - 1] = true;
      continue;
    }
    if ((ch === '*' || ch === '+' || (ch === '{' && /^\{\d+(,\d*)?\}/.test(source.slice(i)))) && stack.length) {
      stack[stack.length - 1] = true;
    }
  }
  return null;
}

function isQuantifierAt(source: string, i: number): boolean {
  const ch = source[i];
  if (ch === '*' || ch === '+') return true;
  if (ch === '{') return /^\{\d+(,\d*)?\}/.test(source.slice(i)) && !/^\{[01](,[01]?)?\}/.test(source.slice(i));
  return false;
}

/** Compiles `source` when it is guarded-safe and valid, else null. */
export function guardedRegex(source: string, flags?: string): RegExp | null {
  if (unsafeRegexReason(source)) return null;
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}
