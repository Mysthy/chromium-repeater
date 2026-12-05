/**
 * PURE position markers for Intruder. A base request is marked with the section sign `§` (Burp's default):
 * every PAIR of `§` delimits one payload position, and the text between them is that position's baseline value.
 * Parsing strips the markers and records each position as an offset range into the clean template, so a generated
 * request is the template with those ranges replaced by payloads. No chrome.*, no I/O.
 */
export const MARKER = '§';

export interface Position {
  /** Offset of the position's first character in the clean template. */
  start: number;
  /** Offset just past the position in the clean template (start === end for an empty baseline). */
  end: number;
  /** The text that stood between the two markers: the value a request uses when this position is not attacked. */
  baseline: string;
}
export interface MarkedRequest {
  /** The request with every `§` removed. */
  template: string;
  positions: Position[];
}
export type MarkerParse =
  | { ok: true; value: MarkedRequest }
  | { ok: false; error: string };

/**
 * Splits a marked request into its clean template and the positions. An odd number of `§` is an error: every
 * position needs an opening and a closing marker. Positions are returned in order, never overlapping.
 */
export function parseMarked(marked: string): MarkerParse {
  let template = '';
  const positions: Position[] = [];
  let inside = false;
  let baseline = '';
  let start = 0;
  for (const ch of marked) {
    if (ch === MARKER) {
      if (!inside) {
        start = template.length;
        baseline = '';
        inside = true;
      } else {
        positions.push({ start, end: template.length, baseline });
        inside = false;
      }
      continue;
    }
    template += ch;
    if (inside) baseline += ch;
  }
  if (inside) return { ok: false, error: 'Unbalanced payload marker (' + MARKER + '): every position needs a closing marker.' };
  return { ok: true, value: { template, positions } };
}

/** Count of positions in a marked request, or 0 when the markers are unbalanced. */
export function countPositions(marked: string): number {
  const parsed = parseMarked(marked);
  return parsed.ok ? parsed.value.positions.length : 0;
}

/** A clean request with no markers. Unbalanced input still yields the marker-free text. */
export function clearMarkers(marked: string): string {
  return marked.split(MARKER).join('');
}

export interface Range {
  start: number;
  end: number;
}
/**
 * Inserts markers around the given ranges of a CLEAN request (offsets into `clean`, as a text editor reports a
 * selection). Ranges are normalized, sorted and must not overlap; a zero-length range marks an empty position.
 */
export function insertMarkers(clean: string, ranges: Range[]): MarkerParse {
  const normalized = ranges
    .map(r => ({ start: Math.min(r.start, r.end), end: Math.max(r.start, r.end) }))
    .filter(r => r.start >= 0 && r.end <= clean.length)
    .sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const r of normalized) {
    if (r.start < cursor) return { ok: false, error: 'Payload positions overlap.' };
    out += clean.slice(cursor, r.start) + MARKER + clean.slice(r.start, r.end) + MARKER;
    cursor = r.end;
  }
  out += clean.slice(cursor);
  return parseMarked(out);
}

/**
 * Auto-detects likely positions in a CLEAN request: the value of every query parameter in the request-target line
 * and of every `key=value` pair on a single-line `application/x-www-form-urlencoded`-looking body. Returns ranges
 * (offsets into `clean`) for `insertMarkers`. Heuristic only; the user adjusts the result.
 */
export function autoRanges(clean: string): Range[] {
  const ranges: Range[] = [];
  const sep = /\r?\n\r?\n/.exec(clean);
  const headEnd = sep ? sep.index : -1;
  const bodyStart = sep ? sep.index + sep[0].length : clean.length;
  // Request-target query string: first line, after the first '?' up to the first space.
  const firstLineEnd = clean.search(/\r?\n/);
  const firstLine = clean.slice(0, firstLineEnd === -1 ? clean.length : firstLineEnd);
  const q = firstLine.indexOf('?');
  const sp = firstLine.indexOf(' ', firstLine.indexOf(' ') + 1);
  if (q !== -1 && (sp === -1 || q < sp)) {
    const query = firstLine.slice(q + 1, sp === -1 ? firstLine.length : sp);
    collectPairs(query, q + 1, ranges);
  }
  // Single-line urlencoded-looking body.
  if (headEnd !== -1) {
    const body = clean.slice(bodyStart);
    if (body && !/\r?\n/.test(body.trim()) && /^[^=&\s]+=.*$/.test(body.trim())) {
      collectPairs(body, bodyStart, ranges);
    }
  }
  return ranges;
}

/** Appends a range for each `key=value` value in a `&`-joined pair string starting at `base` in the source. */
function collectPairs(pairs: string, base: number, ranges: Range[]): void {
  let offset = 0;
  for (const pair of pairs.split('&')) {
    const eq = pair.indexOf('=');
    if (eq !== -1 && eq < pair.length) {
      const valueStart = base + offset + eq + 1;
      ranges.push({ start: valueStart, end: base + offset + pair.length });
    }
    offset += pair.length + 1;
  }
}
