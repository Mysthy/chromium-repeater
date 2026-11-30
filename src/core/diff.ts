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
type Span = { a0: number; a1: number; b0: number; b1: number };

// One row of the LCS table. Hirschberg's split uses forward and reverse rows,
// so even an entirely rewritten document never needs a quadratic traceback table.
function lcsRow(a: string[], b: string[], span: Span, reverse: boolean): Uint32Array {
  const { a0, a1, b0, b1 } = span;
  const row = new Uint32Array(b1 - b0 + 1);
  for (let i = 0; i < a1 - a0; i++) {
    const line = a[reverse ? a1 - i - 1 : a0 + i];
    let diagonal = 0;
    for (let j = 1; j < row.length; j++) {
      const old = row[j];
      row[j] = line === b[reverse ? b1 - j : b0 + j - 1] ? diagonal + 1 : Math.max(row[j - 1], old);
      diagonal = old;
    }
  }
  return row;
}

export function diffLines(left: string, right: string, opts: { maxLines?: number } = {}):
  { ops: LineDiffOp[]; truncated: boolean } {
  const limit = Math.max(0, Math.floor(opts.maxLines ?? 20000));
  const lhs = boundedLines(left, limit);
  const rhs = boundedLines(right, limit);
  const a = lhs.lines, b = rhs.lines;
  const matches: [number, number][] = [];
  const pending: Span[] = [{ a0: 0, a1: a.length, b0: 0, b1: b.length }];
  while (pending.length) {
    let { a0, a1, b0, b1 } = pending.pop()!;
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) matches.push([a0++, b0++]);
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) matches.push([--a1, --b1]);
    if (a0 === a1 || b0 === b1) continue;
    const candidates = new Set(b.slice(b0, b1));
    let first = a0;
    while (first < a1 && !candidates.has(a[first])) first++;
    if (first === a1) continue;
    a0 = first;
    if (a1 - a0 === 1) {
      matches.push([a0, b.indexOf(a[a0], b0)]);
      continue;
    }
    const mid = Math.floor((a0 + a1) / 2);
    const forward = lcsRow(a, b, { a0, a1: mid, b0, b1 }, false);
    const backward = lcsRow(a, b, { a0: mid, a1, b0, b1 }, true);
    let split = 0, best = -1;
    for (let i = 0; i <= b1 - b0; i++) {
      const score = forward[i] + backward[b1 - b0 - i];
      if (score > best) { best = score; split = i; }
    }
    pending.push({ a0, a1: mid, b0, b1: b0 + split }, { a0: mid, a1, b0: b0 + split, b1 });
  }
  matches.sort((x, y) => x[0] - y[0]);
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
  for (const [x, y] of matches) {
    append('delete', a.slice(ai, x));
    append('insert', b.slice(bi, y));
    append('equal', [a[x]]);
  }
  append('delete', a.slice(ai));
  append('insert', b.slice(bi));
  return { ops, truncated: lhs.truncated || rhs.truncated };
}

interface ByteRange {
  type: 'equal' | 'changed' | 'insert' | 'delete';
  aStart: number; aEnd: number; bStart: number; bEnd: number;
}
export function diffBytes(a: Uint8Array, b: Uint8Array, opts: { maxBytes?: number } = {}):
  { ranges: ByteRange[]; truncated: boolean } {
  const limit = Math.max(0, Math.floor(opts.maxBytes ?? 1024 * 1024));
  const aLength = Math.min(limit, a.length), bLength = Math.min(limit, b.length);
  let aEnd = aLength, bEnd = bLength;
  // Anchor a common suffix before comparing offsets, so a single insertion does not shift every following byte.
  while (aEnd > 0 && bEnd > 0 && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
  const ranges: ByteRange[] = [];
  function add(type: ByteRange['type'], aStart: number, aEnd: number, bStart: number, bEnd: number) {
    if (aStart === aEnd && bStart === bEnd) return;
    ranges.push({ type, aStart, aEnd, bStart, bEnd });
  }
  const both = Math.min(aEnd, bEnd);
  for (let i = 0; i < both;) {
    const start = i;
    const equal = a[i] === b[i];
    do { i++; } while (i < both && (a[i] === b[i]) === equal);
    add(equal ? 'equal' : 'changed', start, i, start, i);
  }
  add('delete', both, aEnd, both, both);
  add('insert', aEnd, aEnd, both, bEnd);
  add('equal', aEnd, aLength, bEnd, bLength);
  return { ranges, truncated: aLength < a.length || bLength < b.length };
}
