import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { toSummary } from '../../shared/model';
import { exchange } from '../../test/exchange';
import { mergePage, removeSummaries, upsertSummary } from './store';

describe('History summary store', () => {
  test('upserts newest first, deduplicates by id, and enforces cap', () => {
    const a = toSummary(exchange({ id: 'a', startedAt: 100, status: undefined }));
    const b = toSummary(exchange({ id: 'b', startedAt: 200, status: 200 }));
    const c = toSummary(exchange({ id: 'c', startedAt: 150, status: 204 }));

    let list = upsertSummary([], a, 3);
    list = upsertSummary(list, b, 3);
    list = upsertSummary(list, c, 3);
    assert.deepEqual(list.map(r => r.id), ['b', 'c', 'a']);

    // Update existing id 'a' with status 200 without duplicating.
    const aUpdated = { ...a, status: 200 };
    list = upsertSummary(list, aUpdated, 3);
    assert.deepEqual(list.map(r => r.id), ['b', 'c', 'a']);
    assert.equal(list[2].status, 200);

    // Insert newer item 'd' beyond cap of 3 -> oldest ('a') evicted.
    const d = toSummary(exchange({ id: 'd', startedAt: 300, status: 201 }));
    list = upsertSummary(list, d, 3);
    assert.deepEqual(list.map(r => r.id), ['d', 'b', 'c']);
  });

  test('mergePage preserves existing live entries over older page snapshots and removes by id', () => {
    const live = toSummary(exchange({ id: 'x', startedAt: 200, status: 200 }));
    const stale = toSummary(exchange({ id: 'x', startedAt: 200, status: undefined }));
    const older = toSummary(exchange({ id: 'y', startedAt: 100, status: 404 }));

    const merged = mergePage([live], [stale, older], 10);
    assert.deepEqual(merged.map(r => r.id), ['x', 'y']);
    assert.equal(merged[0].status, 200);

    const trimmed = removeSummaries(merged, ['x']);
    assert.deepEqual(trimmed.map(r => r.id), ['y']);
  });
});
