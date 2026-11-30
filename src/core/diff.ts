export type LineDiffOp = { type: 'equal' | 'insert' | 'delete'; aStart: number; bStart: number; lines: string[] };

function boundedLines(text: string, limit: number) {
  const lines: string[] = [];
  let offset = 0;
  const ending = /\r\n|[\r\n]/g;
  while (offset < text.length && lines.length < limit) {
    const next = ending.exec(text);
    const end = next ? ending.lastIndex : text.length;
    lines.push(text.slice(offset, end));
    offset = end;
  }
  return { lines, truncated: offset < text.length };
}

const DEFAULT_MAX_COST = 8_000_000;

// Myers O((N+M)D) diff with the linear-space "middle snake" refinement (divide and conquer).
// Lines are interned to integers, common prefixes/suffixes are trimmed at every level, and a
// global cost budget bounds the work: a sub-problem that cannot be solved within budget is
// reported as a coarse delete+insert block (and `coarse` is set).
class LineMatcher {
  readonly matchesA: number[] = [];
  readonly matchesB: number[] = [];
  coarse = false;
  private cost = 0;
  private readonly forward: Int32Array;
  private readonly backward: Int32Array;

  constructor(private readonly a: Int32Array, private readonly b: Int32Array, private readonly maxCost: number) {
    const size = (a.length + b.length) + 5;
    this.forward = new Int32Array(size);
    this.backward = new Int32Array(size);
  }

  solve(a0: number, a1: number, b0: number, b1: number): void {
    const { a, b } = this;
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) { this.matchesA.push(a0++); this.matchesB.push(b0++); }
    const tailA: number[] = [], tailB: number[] = [];
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) { tailA.push(--a1); tailB.push(--b1); }
    if (a0 < a1 && b0 < b1) this.split(a0, a1, b0, b1);
    for (let i = tailA.length - 1; i >= 0; i--) { this.matchesA.push(tailA[i]); this.matchesB.push(tailB[i]); }
  }

  private split(a0: number, a1: number, b0: number, b1: number): void {
    if (this.cost > this.maxCost) { this.coarse = true; return; }
    const snake = this.middleSnake(a0, a1, b0, b1);
    // `null` means over budget or (defensively) no progress: leave the block as delete+insert.
    if (!snake || (snake.x === a1 - a0 && snake.y === b1 - b0) || (snake.x === 0 && snake.y === 0)) {
      this.coarse = true;
      return;
    }
    this.solve(a0, a0 + snake.x, b0, b0 + snake.y);
    this.solve(a0 + snake.x, a1, b0 + snake.y, b1);
  }

  private middleSnake(a0: number, a1: number, b0: number, b1: number): { x: number; y: number } | null {
    const { a, b, forward: v1, backward: v2 } = this;
    const n = a1 - a0, m = b1 - b0;
    const delta = n - m;
    const front = (delta & 1) !== 0;
    const maxD = (n + m + 1) >> 1;
    const offset = maxD + 1;
    const length = 2 * maxD + 3;
    v1.fill(-1, 0, length);
    v2.fill(-1, 0, length);
    v1[offset + 1] = 0;
    v2[offset + 1] = 0;
    let k1start = 0, k1end = 0, k2start = 0, k2end = 0;
    for (let d = 0; d <= maxD; d++) {
      this.cost += 2 * d + 2;
      if (this.cost > this.maxCost) return null;
      for (let k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
        const index = offset + k1;
        let x1 = k1 === -d || (k1 !== d && v1[index - 1] < v1[index + 1]) ? v1[index + 1] : v1[index - 1] + 1;
        let y1 = x1 - k1;
        const startX = x1;
        while (x1 < n && y1 < m && a[a0 + x1] === b[b0 + y1]) { x1++; y1++; }
        this.cost += x1 - startX;
        v1[index] = x1;
        if (x1 > n) k1end += 2;
        else if (y1 > m) k1start += 2;
        else if (front) {
          const other = offset + delta - k1;
          if (other >= 0 && other < length && v2[other] !== -1 && x1 >= n - v2[other]) return { x: x1, y: y1 };
        }
      }
      for (let k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
        const index = offset + k2;
        let x2 = k2 === -d || (k2 !== d && v2[index - 1] < v2[index + 1]) ? v2[index + 1] : v2[index - 1] + 1;
        let y2 = x2 - k2;
        const startX = x2;
        while (x2 < n && y2 < m && a[a1 - x2 - 1] === b[b1 - y2 - 1]) { x2++; y2++; }
        this.cost += x2 - startX;
        v2[index] = x2;
        if (x2 > n) k2end += 2;
        else if (y2 > m) k2start += 2;
        else if (!front) {
          const other = offset + delta - k2;
          if (other >= 0 && other < length && v1[other] !== -1) {
            const x1 = v1[other];
            const y1 = offset + x1 - other;
            if (x1 >= n - x2) return { x: x1, y: y1 };
          }
        }
      }
    }
    return null;
  }
}

export function diffLines(left: string, right: string, opts: { maxLines?: number; maxCost?: number } = {}):
  { ops: LineDiffOp[]; truncated: boolean; coarse: boolean } {
  const limit = Math.max(0, Math.floor(opts.maxLines ?? 20000));
  const lhs = boundedLines(left, limit);
  const rhs = boundedLines(right, limit);
  const a = lhs.lines, b = rhs.lines;
  const ids = new Map<string, number>();
  const intern = (lines: string[]) => Int32Array.from(lines, line => {
    let id = ids.get(line);
    if (id === undefined) { id = ids.size; ids.set(line, id); }
    return id;
  });
  const matcher = new LineMatcher(intern(a), intern(b), Math.max(0, opts.maxCost ?? DEFAULT_MAX_COST));
  matcher.solve(0, a.length, 0, b.length);
  const order = Array.from(matcher.matchesA.keys()).sort((x, y) => matcher.matchesA[x] - matcher.matchesA[y]);

  const ops: LineDiffOp[] = [];
  let ai = 0, bi = 0;
  function append(type: LineDiffOp['type'], lines: string[]) {
    if (!lines.length) return;
    const previous = ops[ops.length - 1];
    if (previous?.type === type) {
      for (const line of lines) previous.lines.push(line);
    } else ops.push({ type, aStart: ai, bStart: bi, lines });
    if (type !== 'insert') ai += lines.length;
    if (type !== 'delete') bi += lines.length;
  }
  for (const index of order) {
    const x = matcher.matchesA[index], y = matcher.matchesB[index];
    append('delete', a.slice(ai, x));
    append('insert', b.slice(bi, y));
    append('equal', [a[x]]);
  }
  append('delete', a.slice(ai));
  append('insert', b.slice(bi));
  return { ops, truncated: lhs.truncated || rhs.truncated, coarse: matcher.coarse };
}

interface ByteRange {
  type: 'equal' | 'changed' | 'insert' | 'delete';
  aStart: number; aEnd: number; bStart: number; bEnd: number;
}
const DEFAULT_MAX_RANGES = 10000;

// Common prefix and suffix are anchored first so a single insertion or deletion does not mark every
// following byte as changed. The remaining middle is compared positionally; its range count is capped
// (the rest of the middle is then coalesced into one "changed" range and `truncated`/`coarse` are set).
export function diffBytes(a: Uint8Array, b: Uint8Array, opts: { maxBytes?: number; maxRanges?: number } = {}):
  { ranges: ByteRange[]; truncated: boolean; coarse: boolean } {
  const limit = Math.max(0, Math.floor(opts.maxBytes ?? 1024 * 1024));
  const maxRanges = Math.max(8, Math.floor(opts.maxRanges ?? DEFAULT_MAX_RANGES));
  const aLength = Math.min(limit, a.length), bLength = Math.min(limit, b.length);
  const shortest = Math.min(aLength, bLength);
  let prefix = 0;
  while (prefix < shortest && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shortest - prefix && a[aLength - 1 - suffix] === b[bLength - 1 - suffix]) suffix++;
  const aEnd = aLength - suffix, bEnd = bLength - suffix;

  const ranges: ByteRange[] = [];
  function add(type: ByteRange['type'], aStart: number, aStop: number, bStart: number, bStop: number) {
    if (aStart === aStop && bStart === bStop) return;
    ranges.push({ type, aStart, aEnd: aStop, bStart, bEnd: bStop });
  }
  add('equal', 0, prefix, 0, prefix);
  const both = prefix + Math.min(aEnd - prefix, bEnd - prefix);
  // Reserve room for the tail ranges added below (delete/insert, coalesced remainder, suffix).
  const cap = maxRanges - 4;
  let coarse = false;
  for (let i = prefix; i < both;) {
    if (ranges.length >= cap) {
      add('changed', i, both, i, both);
      coarse = true;
      break;
    }
    const start = i;
    const equal = a[i] === b[i];
    do { i++; } while (i < both && (a[i] === b[i]) === equal);
    add(equal ? 'equal' : 'changed', start, i, start, i);
  }
  add('delete', both, aEnd, both, both);
  add('insert', aEnd, aEnd, both, bEnd);
  add('equal', aEnd, aLength, bEnd, bLength);
  return { ranges, truncated: aLength < a.length || bLength < b.length || coarse, coarse };
}
