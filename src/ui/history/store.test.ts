import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { toSummary } from '../../shared/model';
import { exchange } from '../../test/exchange';
import {
  applyCleared,
  applyHeadPage,
  applyLiveBatch,
  applyOlderPage,
  applyPortBatch,
  applyRemovals,
  createHistoryStoreState,
  mergePage,
  removeSummaries,
  upsertSummary,
} from './store';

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

  test('keeps a separate DB cursor (oldestPaged) and prevents paging holes on older unknown live upserts', () => {
    const s10 = toSummary(exchange({ id: '10', startedAt: 100 }));
    const s9 = toSummary(exchange({ id: '9', startedAt: 90 }));
    const s8 = toSummary(exchange({ id: '8', startedAt: 80, status: undefined }));
    const s7 = toSummary(exchange({ id: '7', startedAt: 70 }));
    const s6 = toSummary(exchange({ id: '6', startedAt: 60 }));
    const s4 = toSummary(exchange({ id: '4', startedAt: 40 }));
    const s11 = toSummary(exchange({ id: '11', startedAt: 110 }));

    // Initial page of 3 items -> hasMore=true, oldestPaged=(80, '8').
    let state = applyHeadPage(createHistoryStoreState(), [s10, s9, s8], { pageLimit: 3, cap: 50 });
    assert.equal(state.hasMore, true);
    assert.deepEqual(state.oldestPaged, { startedAt: 80, id: '8' });
    assert.deepEqual(state.items.map(r => r.id), ['10', '9', '8']);

    // Unknown older live upsert (4@40) while hasMore=true must NOT advance cursor or create a hole.
    state = applyLiveBatch(state, [s4], 50);
    assert.deepEqual(state.items.map(r => r.id), ['10', '9', '8']);
    assert.deepEqual(state.oldestPaged, { startedAt: 80, id: '8' });

    // Known id update (8@80) and newer live insert (11@110) both apply without changing oldestPaged.
    state = applyLiveBatch(state, [{ ...s8, status: 200 }, s11], 50);
    assert.deepEqual(state.items.map(r => r.id), ['11', '10', '9', '8']);
    assert.equal(state.items[3].status, 200);
    assert.deepEqual(state.oldestPaged, { startedAt: 80, id: '8' });

    // Next older DB page fetched from oldestPaged (80, '8') loads 7 and 6 cleanly; no rows skipped.
    state = applyOlderPage(state, [s7, s6], { expectedGeneration: state.generation, pageLimit: 3, cap: 50 });
    assert.equal(state.hasMore, false);
    assert.deepEqual(state.oldestPaged, { startedAt: 60, id: '6' });
    assert.deepEqual(state.items.map(r => r.id), ['11', '10', '9', '8', '7', '6']);

    // Once hasMore=false, older live upserts are accepted.
    state = applyLiveBatch(state, [s4], 50);
    assert.deepEqual(state.items.map(r => r.id), ['11', '10', '9', '8', '7', '6', '4']);
  });

  test('clear during load drops the page (hard generation)', () => {
    const s10 = toSummary(exchange({ id: '10', startedAt: 100 }));
    const s9 = toSummary(exchange({ id: '9', startedAt: 90 }));
    const s8 = toSummary(exchange({ id: '8', startedAt: 80 }));
    const s7 = toSummary(exchange({ id: '7', startedAt: 70 }));

    const loaded = applyHeadPage(createHistoryStoreState(), [s10, s9], { pageLimit: 2, cap: 50 });
    const genBeforeClear = loaded.generation;

    const cleared = applyCleared(loaded);
    assert.equal(cleared.generation, genBeforeClear + 1);
    assert.deepEqual(cleared.items, []);
    assert.equal(cleared.oldestPaged, null);
    assert.equal(cleared.hasMore, false);

    const afterStaleClearPage = applyOlderPage(cleared, [s8, s7], {
      expectedGeneration: genBeforeClear,
      pageLimit: 2,
      cap: 50,
    });
    assert.equal(afterStaleClearPage, cleared);

    const afterStaleHead = applyHeadPage(cleared, [s10, s9], {
      expectedGeneration: genBeforeClear,
      pageLimit: 2,
      cap: 50,
      preferPage: true,
    });
    assert.equal(afterStaleHead, cleared);

    // Initial head load started on a fresh store, then cleared: page is dropped too.
    const fresh = createHistoryStoreState();
    const clearedFresh = applyCleared(fresh);
    const droppedInitial = applyHeadPage(clearedFresh, [s10, s9], {
      expectedGeneration: fresh.generation,
      pageLimit: 2,
      cap: 50,
    });
    assert.equal(droppedInitial, clearedFresh);
  });

  test('removal during initial head load keeps the page, filters removed ids and sets the cursor', () => {
    const s10 = toSummary(exchange({ id: '10', startedAt: 100 }));
    const s9 = toSummary(exchange({ id: '9', startedAt: 90 }));
    const s8 = toSummary(exchange({ id: '8', startedAt: 80 }));

    const initial = createHistoryStoreState();
    const reqGen = initial.generation;
    const reqSeq = initial.removalSeq;

    // exchanges-removed (maxExchanges flush) arrives while the head page is in flight.
    const afterRemove = applyRemovals(initial, ['9']);
    assert.equal(afterRemove.generation, reqGen);
    assert.equal(afterRemove.removalSeq, reqSeq + 1);

    const next = applyHeadPage(afterRemove, [s10, s9, s8], {
      expectedGeneration: reqGen,
      sinceRemovalSeq: reqSeq,
      pageLimit: 3,
      cap: 50,
    });
    assert.deepEqual(next.items.map(r => r.id), ['10', '8']);
    assert.deepEqual(next.oldestPaged, { startedAt: 80, id: '8' });
    assert.equal(next.hasMore, true);
    assert.equal(next.indexById.size, 2);

    // A page requested after the removal is not filtered by the older tombstone.
    const reloaded = applyHeadPage(afterRemove, [s9], {
      expectedGeneration: reqGen,
      sinceRemovalSeq: afterRemove.removalSeq,
      pageLimit: 3,
      cap: 50,
    });
    assert.deepEqual(reloaded.items.map(r => r.id), ['9']);
  });

  test('removal during loadMore keeps the page, filters removed ids and advances the cursor', () => {
    const s10 = toSummary(exchange({ id: '10', startedAt: 100 }));
    const s9 = toSummary(exchange({ id: '9', startedAt: 90 }));
    const s8 = toSummary(exchange({ id: '8', startedAt: 80 }));
    const s7 = toSummary(exchange({ id: '7', startedAt: 70 }));

    const loaded = applyHeadPage(createHistoryStoreState(), [s10, s9], { pageLimit: 2, cap: 50 });
    const reqGen = loaded.generation;
    const reqSeq = loaded.removalSeq;

    const afterRemove = applyRemovals(loaded, ['9', '7']);
    assert.equal(afterRemove.generation, reqGen);
    assert.deepEqual(afterRemove.items.map(r => r.id), ['10']);

    const next = applyOlderPage(afterRemove, [s8, s7], {
      expectedGeneration: reqGen,
      sinceRemovalSeq: reqSeq,
      pageLimit: 2,
      cap: 50,
    });
    assert.deepEqual(next.items.map(r => r.id), ['10', '8']);
    assert.deepEqual(next.oldestPaged, { startedAt: 70, id: '7' });
    assert.equal(next.hasMore, true);
  });

  test('tombstones are bounded and reset on clear', () => {
    let state = createHistoryStoreState();
    state = applyRemovals(state, ['a', 'b']);
    assert.equal(state.tombstones.size, 2);
    state = applyCleared(state);
    assert.equal(state.tombstones.size, 0);
  });

  test('applyLiveBatch trimming to the cap stops paging and keeps the cursor aligned', () => {
    const rows = [5, 4, 3].map(n => toSummary(exchange({ id: String(n), startedAt: n * 10 })));
    let state = applyHeadPage(createHistoryStoreState(), rows, { pageLimit: 3, cap: 3 });
    // cap reached already -> hasMore=false from head page.
    assert.equal(state.hasMore, false);

    state = { ...createHistoryStoreState(), items: rows, indexById: new Map(rows.map((r, i) => [r.id, i])), oldestPaged: { startedAt: 30, id: '3' }, hasMore: true };
    const newest = toSummary(exchange({ id: '6', startedAt: 60 }));
    const next = applyLiveBatch(state, [newest], 3);
    assert.deepEqual(next.items.map(r => r.id), ['6', '5', '4']);
    assert.equal(next.hasMore, false);
    assert.deepEqual(next.oldestPaged, { startedAt: 40, id: '4' });
  });

  test('reconnect head resync merges fresher DB snapshots, preserves post-resync live touches, and resets on disjoint gap', () => {
    const s3Stale = toSummary(exchange({ id: '3', startedAt: 30, status: undefined }));
    const s2 = toSummary(exchange({ id: '2', startedAt: 20, status: 200 }));
    const s1 = toSummary(exchange({ id: '1', startedAt: 10, status: 200 }));

    let state = applyHeadPage(createHistoryStoreState(), [s3Stale, s2], { pageLimit: 2, cap: 50 });
    state = applyOlderPage(state, [s1], { expectedGeneration: state.generation, pageLimit: 2, cap: 50 });
    assert.deepEqual(state.oldestPaged, { startedAt: 10, id: '1' });

    // Reconnect resync brings updated status for '3' and new item '4', while '4' was also live-touched with fresher status 201.
    const s4Live = toSummary(exchange({ id: '4', startedAt: 40, status: 201 }));
    state = applyLiveBatch(state, [s4Live], 50);

    const s4Db = toSummary(exchange({ id: '4', startedAt: 40, status: undefined }));
    const s3Db = toSummary(exchange({ id: '3', startedAt: 30, status: 200 }));
    const resynced = applyHeadPage(state, [s4Db, s3Db], {
      expectedGeneration: state.generation,
      pageLimit: 2,
      cap: 50,
      preferPage: true,
      preserveExistingIds: new Set(['4']),
    });
    assert.deepEqual(resynced.items.map(r => r.id), ['4', '3', '2', '1']);
    assert.equal(resynced.items[0].status, 201); // preserved live touch
    assert.equal(resynced.items[1].status, 200); // updated from DB resync
    assert.deepEqual(resynced.oldestPaged, { startedAt: 10, id: '1' }); // kept older cursor

    // Disjoint full reconnect head (all newer than previous head '4') resets window so missing middle rows can be paged.
    const s9 = toSummary(exchange({ id: '9', startedAt: 90 }));
    const s8 = toSummary(exchange({ id: '8', startedAt: 80 }));
    const disjoint = applyHeadPage(resynced, [s9, s8], {
      expectedGeneration: resynced.generation,
      pageLimit: 2,
      cap: 50,
      preferPage: true,
    });
    assert.deepEqual(disjoint.items.map(r => r.id), ['9', '8']);
    assert.deepEqual(disjoint.oldestPaged, { startedAt: 80, id: '8' });
    assert.equal(disjoint.hasMore, true);
  });

  test('applyPortBatch deduplicates with indexById Map and preserves exact index mapping', () => {
    const base = applyHeadPage(
      createHistoryStoreState(),
      [
        toSummary(exchange({ id: 'b', startedAt: 200, status: undefined })),
        toSummary(exchange({ id: 'a', startedAt: 100, status: 200 })),
      ],
      { pageLimit: 10, cap: 4 },
    );

    const next = applyPortBatch(
      base,
      [
        { type: 'exchange', summary: toSummary(exchange({ id: 'b', startedAt: 200, status: 200 })) },
        { type: 'exchange', summary: toSummary(exchange({ id: 'b', startedAt: 200, status: 204 })) },
        { type: 'exchange', summary: toSummary(exchange({ id: 'c', startedAt: 300, status: 201 })) },
        { type: 'exchange', summary: toSummary(exchange({ id: 'd', startedAt: 250, status: 202 })) },
        { type: 'exchanges-removed', ids: ['a'] },
        { type: 'exchange', summary: toSummary(exchange({ id: 'e', startedAt: 400, status: 200 })) },
      ],
      4,
    );

    assert.deepEqual(next.items.map(r => r.id), ['e', 'c', 'd', 'b']);
    assert.equal(next.items[3].status, 204);
    assert.equal(next.indexById.size, next.items.length);
    for (let i = 0; i < next.items.length; i++) {
      assert.equal(next.indexById.get(next.items[i].id), i);
    }
  });
});
