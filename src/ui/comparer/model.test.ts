import { describe, expect, it } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { byteDiffStats } from './model';

const bytes = (text: string) => utf8Encode(text);

describe('byteDiffStats', () => {
  it('reports two empty buffers as identical', () => {
    const stats = byteDiffStats(new Uint8Array(), new Uint8Array());
    expect(stats.identical).toBe(true);
    expect(stats).toMatchObject({ sizeA: 0, sizeB: 0, equalBytes: 0, changedBytes: 0 });
  });

  it('reports equal buffers as identical with every byte counted as equal', () => {
    const stats = byteDiffStats(bytes('hello'), bytes('hello'));
    expect(stats.identical).toBe(true);
    expect(stats.equalBytes).toBe(5);
    expect(stats.changedBytes + stats.insertedBytes + stats.deletedBytes).toBe(0);
  });

  it('counts inserted bytes when B is longer', () => {
    const stats = byteDiffStats(bytes('abc'), bytes('abcde'));
    expect(stats.identical).toBe(false);
    expect(stats.insertedBytes).toBe(2);
    expect(stats.deletedBytes).toBe(0);
    expect(stats.equalBytes).toBe(3);
  });

  it('counts deleted bytes when A is longer', () => {
    const stats = byteDiffStats(bytes('abcde'), bytes('abc'));
    expect(stats.deletedBytes).toBe(2);
    expect(stats.insertedBytes).toBe(0);
  });

  it('counts changed bytes for an in-place substitution', () => {
    const stats = byteDiffStats(bytes('abXde'), bytes('abYde'));
    expect(stats.changedBytes).toBe(1);
    expect(stats.equalBytes).toBe(4);
    expect(stats.identical).toBe(false);
  });
});
