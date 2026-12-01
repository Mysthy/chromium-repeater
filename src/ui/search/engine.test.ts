import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { deleteDB } from 'idb';
import { describe, test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { closeSharedDb, DB_NAME, openDb, type Database } from '../../shared/db';
import { exchange } from '../../test/exchange';
import { DEFAULT_MATCH_BATCH_SIZE, runDbSearch } from './engine';
import { MAX_SEARCH_PATTERN_LENGTH } from './match';

async function withFreshDb<T>(fn: (db: Database) => Promise<T>): Promise<T> {
  await closeSharedDb();
  await deleteDB(DB_NAME);
  const db = await openDb();
  try {
    return await fn(db);
  } finally {
    db.close();
    await closeSharedDb();
    await deleteDB(DB_NAME);
  }
}

describe('runDbSearch with fake-indexeddb', () => {
  test('matches metadata and bodies, skips capture-gap rows, and batches matches >= 500 by default', async () => {
    assert.ok(DEFAULT_MATCH_BATCH_SIZE >= 500);

    await withFreshDb(async db => {
      await db.put('exchanges', exchange({
        id: 'gap:r:1',
        kind: 'capture-gap',
        startedAt: 500,
        url: 'needle-in-gap',
        gap: { reason: 'needle-in-gap', from: 500, to: 550 },
      }));
      await db.put('exchanges', exchange({
        id: 'ex-url',
        startedAt: 400,
        url: 'https://api.example.test/items?q=needle',
      }));
      await db.put('exchanges', exchange({
        id: 'ex-hdr',
        startedAt: 300,
        requestHeaders: [{ name: 'X-Custom', value: 'has-NEEDLE-hdr' }],
      }));
      await db.put('exchanges', exchange({
        id: 'ex-req-body',
        startedAt: 200,
        requestBody: { state: 'captured', bodyId: 'body-req', size: 16 },
      }));
      await db.put('bodies', {
        id: 'body-req',
        exchangeId: 'ex-req-body',
        part: 'request',
        data: utf8Encode('payload=needle42'),
        size: 16,
        createdAt: 200,
        lastAccessedAt: 200,
      });
      await db.put('exchanges', exchange({
        id: 'ex-res-body',
        startedAt: 100,
        responseBody: { state: 'captured', bodyId: 'body-res', size: 20 },
      }));
      await db.put('bodies', {
        id: 'body-res',
        exchangeId: 'ex-res-body',
        part: 'response',
        data: utf8Encode('{"found":"needle!"}'),
        size: 19,
        createdAt: 100,
        lastAccessedAt: 100,
      });
      await db.put('exchanges', exchange({
        id: 'ex-miss',
        startedAt: 50,
        url: 'https://example.test/other',
      }));

      const batches: string[][] = [];
      const result = await runDbSearch(db, {
        pattern: 'needle',
        regex: false,
        maxBytesPerBody: 1024 * 1024,
        maxTotalBytes: 10 * 1024 * 1024,
        onMatches: ids => batches.push(ids),
      });

      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.canceled, false);
      assert.equal(result.matchedCount, 4);
      assert.equal(result.stats.skippedBodies, 0);
      assert.equal(result.stats.truncated, false);
      assert.equal(batches.length, 1);
      assert.deepEqual(batches[0], ['ex-url', 'ex-hdr', 'ex-req-body', 'ex-res-body']);
    });
  });

  test('supports cancel and superseding queries cleanly without emitting stale matches', async () => {
    await withFreshDb(async db => {
      for (let i = 1; i <= 20; i++) {
        await db.put('exchanges', exchange({
          id: `ex-${String(i).padStart(2, '0')}`,
          startedAt: i * 10,
          url: `https://example.test/${i % 2 === 0 ? 'alpha' : 'beta'}/${i}`,
        }));
      }

      // 1. Direct cancellation mid-scan between pages.
      let canceled = false;
      const canceledMatches: string[] = [];
      let yieldCount = 0;
      const cancelResult = await runDbSearch(db, {
        pattern: 'alpha',
        regex: false,
        maxBytesPerBody: 1024,
        maxTotalBytes: 1024 * 1024,
        pageSize: 4,
        matchBatchSize: 2,
        isCanceled: () => canceled,
        onMatches: ids => canceledMatches.push(...ids),
        yieldBetweenPages: async () => {
          yieldCount += 1;
          if (yieldCount === 1) {
            canceled = true;
          }
        },
      });

      assert.equal(cancelResult.ok, true);
      if (!cancelResult.ok) return;
      assert.equal(cancelResult.canceled, true);
      assert.ok(canceledMatches.length < 10);

      // 2. Superseding query: query 2 starts while query 1 yields, invalidating query 1.
      let activeQueryId = 1;
      const q1Matches: string[] = [];
      const q2Matches: string[] = [];
      const gate: { release: (() => void) | null } = { release: null };
      let q1YieldReached: (() => void) | null = null;
      const q1AtYield = new Promise<void>(resolve => {
        q1YieldReached = resolve;
      });

      const q1Promise = runDbSearch(db, {
        pattern: 'alpha',
        regex: false,
        maxBytesPerBody: 1024,
        maxTotalBytes: 1024 * 1024,
        pageSize: 4,
        matchBatchSize: 100,
        progressIntervalMs: 60_000,
        isCanceled: () => activeQueryId !== 1,
        onMatches: ids => q1Matches.push(...ids),
        yieldBetweenPages: () => {
          q1YieldReached?.();
          return new Promise<void>(resolve => {
            gate.release = resolve;
          });
        },
      });

      await q1AtYield;
      // Supersede query 1 with query 2.
      activeQueryId = 2;
      gate.release?.();

      const q2Promise = runDbSearch(db, {
        pattern: 'beta',
        regex: false,
        maxBytesPerBody: 1024,
        maxTotalBytes: 1024 * 1024,
        pageSize: 4,
        matchBatchSize: 500,
        isCanceled: () => activeQueryId !== 2,
        onMatches: ids => q2Matches.push(...ids),
      });

      const [q1Result, q2Result] = await Promise.all([q1Promise, q2Promise]);
      assert.equal(q1Result.ok, true);
      if (q1Result.ok) {
        assert.equal(q1Result.canceled, true);
      }
      assert.deepEqual(q1Matches, []);

      assert.equal(q2Result.ok, true);
      if (q2Result.ok) {
        assert.equal(q2Result.canceled, false);
        assert.equal(q2Result.matchedCount, 10);
      }
      assert.equal(q2Matches.length, 10);
      assert.ok(q2Matches.every(id => !id.endsWith('2') && !id.endsWith('4') && !id.endsWith('6') && !id.endsWith('8') && !id.endsWith('0')));
    });
  });

  test('enforces maxBytesPerBody and maxTotalBytes limits and reports skippedBodies', async () => {
    await withFreshDb(async db => {
      // Three 100-byte bodies where the needle appears only at the very end (bytes 94..100).
      for (let i = 1; i <= 3; i++) {
        const payload = utf8Encode('x'.repeat(94) + 'NEEDLE');
        await db.put('exchanges', exchange({
          id: `big-${i}`,
          startedAt: i * 10,
          responseBody: { state: 'captured', bodyId: `body-${i}`, size: payload.byteLength },
        }));
        await db.put('bodies', {
          id: `body-${i}`,
          exchangeId: `big-${i}`,
          part: 'response',
          data: payload,
          size: payload.byteLength,
          createdAt: i * 10,
          lastAccessedAt: i * 10,
        });
      }

      // Per-body cap of 50 bytes truncates all 3 bodies before byte 94.
      const perBodyRes = await runDbSearch(db, {
        pattern: 'NEEDLE',
        regex: false,
        maxBytesPerBody: 50,
        maxTotalBytes: 1000,
      });
      assert.equal(perBodyRes.ok, true);
      if (!perBodyRes.ok) return;
      assert.equal(perBodyRes.matchedCount, 0);
      assert.equal(perBodyRes.stats.scannedBytes, 150);
      assert.equal(perBodyRes.stats.skippedBodies, 3);
      assert.equal(perBodyRes.stats.truncated, true);

      // Total cap of 120 bytes with 100 bytes per body: first body matches (100 scanned),
      // second body truncated at 20 remaining bytes (skipped #1), third body skipped immediately (skipped #2).
      const totalCapMatches: string[] = [];
      const totalCapRes = await runDbSearch(db, {
        pattern: 'NEEDLE',
        regex: false,
        maxBytesPerBody: 100,
        maxTotalBytes: 120,
        onMatches: ids => totalCapMatches.push(...ids),
      });
      assert.equal(totalCapRes.ok, true);
      if (!totalCapRes.ok) return;
      assert.deepEqual(totalCapMatches, ['big-3']);
      assert.equal(totalCapRes.stats.scannedBytes, 120);
      assert.equal(totalCapRes.stats.skippedBodies, 2);
      assert.equal(totalCapRes.stats.truncated, true);

      // Pattern length cap returns a clean error result.
      const tooLong = await runDbSearch(db, {
        pattern: 'a'.repeat(MAX_SEARCH_PATTERN_LENGTH + 1),
        regex: true,
        maxBytesPerBody: 1024,
        maxTotalBytes: 4096,
      });
      assert.equal(tooLong.ok, false);
    });
  });
});
