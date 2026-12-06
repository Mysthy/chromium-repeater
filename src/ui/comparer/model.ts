import { diffBytes } from '../../core/diff';

export interface ByteDiffStats {
  sizeA: number;
  sizeB: number;
  equalBytes: number;
  changedBytes: number;
  insertedBytes: number;
  deletedBytes: number;
  /** Proven byte-for-byte equal (nothing changed, nothing cut at the diff cap). */
  identical: boolean;
  truncated: boolean;
  coarse: boolean;
}

/** Aggregate the byte ranges from `diffBytes` into counts for the Comparer's byte-mode summary. Pure (no chrome/DOM). */
export function byteDiffStats(a: Uint8Array, b: Uint8Array): ByteDiffStats {
  const { ranges, truncated, coarse } = diffBytes(a, b);
  const stats: ByteDiffStats = {
    sizeA: a.length,
    sizeB: b.length,
    equalBytes: 0,
    changedBytes: 0,
    insertedBytes: 0,
    deletedBytes: 0,
    identical: false,
    truncated,
    coarse,
  };
  for (const range of ranges) {
    if (range.type === 'equal') stats.equalBytes += range.aEnd - range.aStart;
    else if (range.type === 'changed') stats.changedBytes += range.aEnd - range.aStart;
    else if (range.type === 'insert') stats.insertedBytes += range.bEnd - range.bStart;
    else if (range.type === 'delete') stats.deletedBytes += range.aEnd - range.aStart;
  }
  // Size differences always surface as insert/delete bytes, so the three change counts cover every difference.
  stats.identical = !truncated
    && stats.changedBytes === 0
    && stats.insertedBytes === 0
    && stats.deletedBytes === 0;
  return stats;
}
