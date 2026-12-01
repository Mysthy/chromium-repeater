import type { Exchange } from '../../shared/model';

export interface SearchQuery {
  pattern: string;
  regex?: boolean;
  caseSensitive?: boolean;
}

export type CompiledMatcher =
  | { kind: 'substring'; needle: string; caseSensitive: boolean }
  | { kind: 'regex'; regex: RegExp };

export type CompileMatcherResult =
  | { ok: true; matcher: CompiledMatcher }
  | { ok: false; error: string };

export interface MatchBytesOptions {
  maxBytes?: number;
  chunkBytes?: number;
  overlapChars?: number;
  isCanceled?: () => boolean;
}

export interface MatchBytesResult {
  matched: boolean;
  scannedBytes: number;
  truncated: boolean;
  canceled: boolean;
}

export const MAX_SEARCH_PATTERN_LENGTH = 500;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_REGEX_OVERLAP_CHARS = 256;

export function compileMatcher(query: SearchQuery): CompileMatcherResult {
  if (!query.pattern) {
    return { ok: false, error: 'Search pattern is empty.' };
  }
  if (query.pattern.length > MAX_SEARCH_PATTERN_LENGTH) {
    return {
      ok: false,
      error: `Search pattern is too long (max ${MAX_SEARCH_PATTERN_LENGTH} characters).`,
    };
  }
  const caseSensitive = Boolean(query.caseSensitive);
  if (query.regex) {
    try {
      const regex = new RegExp(query.pattern, caseSensitive ? '' : 'i');
      return { ok: true, matcher: { kind: 'regex', regex } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid regular expression.' };
    }
  }
  return {
    ok: true,
    matcher: {
      kind: 'substring',
      needle: caseSensitive ? query.pattern : query.pattern.toLowerCase(),
      caseSensitive,
    },
  };
}

export function matchText(text: string, matcher: CompiledMatcher): boolean {
  if (!text) return false;
  if (matcher.kind === 'substring') {
    const haystack = matcher.caseSensitive ? text : text.toLowerCase();
    return haystack.includes(matcher.needle);
  }
  matcher.regex.lastIndex = 0;
  return matcher.regex.test(text);
}

export function matchBytes(
  bytes: Uint8Array,
  matcher: CompiledMatcher,
  opts: MatchBytesOptions = {},
): MatchBytesResult {
  const maxBytes = opts.maxBytes !== undefined ? Math.max(0, Math.trunc(opts.maxBytes)) : bytes.byteLength;
  const limit = Math.min(bytes.byteLength, maxBytes);
  const truncated = limit < bytes.byteLength;

  if (limit === 0) {
    return {
      matched: false,
      scannedBytes: 0,
      truncated,
      canceled: Boolean(opts.isCanceled?.()),
    };
  }

  const chunkBytes = Math.max(1, Math.trunc(opts.chunkBytes ?? DEFAULT_CHUNK_BYTES));
  const overlapChars = matcher.kind === 'substring'
    ? Math.max(0, matcher.needle.length - 1)
    : Math.max(0, Math.trunc(opts.overlapChars ?? DEFAULT_REGEX_OVERLAP_CHARS));

  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let carry = '';
  let offset = 0;

  while (offset < limit) {
    if (opts.isCanceled?.()) {
      return { matched: false, scannedBytes: offset, truncated: false, canceled: true };
    }

    const end = Math.min(limit, offset + chunkBytes);
    const slice = bytes.subarray(offset, end);
    const decoded = decoder.decode(slice, { stream: end < limit });
    const windowText = carry + decoded;

    if (matchText(windowText, matcher)) {
      return { matched: true, scannedBytes: end, truncated, canceled: false };
    }

    if (overlapChars > 0) {
      carry = windowText.length > overlapChars ? windowText.slice(-overlapChars) : windowText;
    } else {
      carry = '';
    }
    offset = end;
  }

  return { matched: false, scannedBytes: limit, truncated, canceled: false };
}

export function matchExchangeMetadata(exchange: Exchange, matcher: CompiledMatcher): boolean {
  if (matchText(exchange.url, matcher)) return true;
  if (matchText(exchange.method, matcher)) return true;
  if (matchText(exchange.host, matcher)) return true;
  if (exchange.error && matchText(exchange.error, matcher)) return true;

  for (const header of exchange.requestHeaders) {
    if (matchText(`${header.name}: ${header.value}`, matcher)) return true;
  }
  if (exchange.responseHeaders) {
    for (const header of exchange.responseHeaders) {
      if (matchText(`${header.name}: ${header.value}`, matcher)) return true;
    }
  }
  return false;
}
