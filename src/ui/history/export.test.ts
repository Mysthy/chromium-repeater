import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { deleteDB } from 'idb';
import { describe, test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { closeSharedDb, DB_NAME, openDb, type Database } from '../../shared/db';
import { exchange } from '../../test/exchange';
import { buildExportBlob } from './export';

async function withSeededDb<T>(fn: (db: Database) => Promise<T>): Promise<T> {
  await closeSharedDb();
  await deleteDB(DB_NAME);
  const db = await openDb();
  try {
    const reqBytes = utf8Encode('{"username":"alice","password":"super-secret-password"}');
    const resBytes = utf8Encode('{"ok":true,"api_key":"super-secret-apikey"}');
    const binBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xff);

    await db.put('exchanges', exchange({
      id: 'ex-1',
      startedAt: 200,
      endedAt: 260,
      method: 'POST',
      url: 'https://api.example.test/login?token=super-secret-query',
      host: 'api.example.test',
      requestHeaders: [
        { name: 'Authorization', value: 'Bearer super-secret-jwt' },
        { name: 'Cookie', value: 'session=super-secret-cookie' },
        { name: 'Content-Type', value: 'application/json' },
      ],
      responseHeaders: [
        { name: 'Set-Cookie', value: 'sid=super-secret-setcookie; HttpOnly' },
        { name: 'Content-Type', value: 'application/json' },
      ],
      requestBody: { state: 'captured', bodyId: 'b-req-1', size: reqBytes.byteLength, mimeType: 'application/json' },
      responseBody: { state: 'captured', bodyId: 'b-res-1', size: resBytes.byteLength, mimeType: 'application/json' },
    }));
    await db.put('bodies', {
      id: 'b-req-1',
      exchangeId: 'ex-1',
      part: 'request',
      data: reqBytes,
      size: reqBytes.byteLength,
      mimeType: 'application/json',
      createdAt: 200,
      lastAccessedAt: 200,
    });
    await db.put('bodies', {
      id: 'b-res-1',
      exchangeId: 'ex-1',
      part: 'response',
      data: resBytes,
      size: resBytes.byteLength,
      mimeType: 'application/json',
      createdAt: 200,
      lastAccessedAt: 200,
    });

    await db.put('exchanges', exchange({
      id: 'ex-2',
      startedAt: 100,
      endedAt: 120,
      method: 'GET',
      url: 'https://api.example.test/logo.png',
      host: 'api.example.test',
      mimeType: 'image/png',
      responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
      responseBody: { state: 'captured', bodyId: 'b-res-2', size: binBytes.byteLength, mimeType: 'image/png' },
    }));
    await db.put('bodies', {
      id: 'b-res-2',
      exchangeId: 'ex-2',
      part: 'response',
      data: binBytes,
      size: binBytes.byteLength,
      mimeType: 'image/png',
      createdAt: 100,
      lastAccessedAt: 100,
    });

    return await fn(db);
  } finally {
    db.close();
    await closeSharedDb();
    await deleteDB(DB_NAME);
  }
}

describe('buildExportBlob with fake-indexeddb', () => {
  test('redacts secrets and excludes bodies by default for both HAR and JSON', async () => {
    await withSeededDb(async db => {
      for (const format of ['har', 'json'] as const) {
        const blob = await buildExportBlob({
          format,
          ids: ['ex-1', 'ex-2'],
          db,
        });
        const text = await blob.text();

        assert.ok(!text.includes('super-secret-query'), `${format} leaked query secret`);
        assert.ok(!text.includes('super-secret-jwt'), `${format} leaked Authorization`);
        assert.ok(!text.includes('super-secret-cookie'), `${format} leaked Cookie`);
        assert.ok(!text.includes('super-secret-setcookie'), `${format} leaked Set-Cookie`);
        assert.ok(!text.includes('super-secret-password'), `${format} leaked request body`);
        assert.ok(!text.includes('super-secret-apikey'), `${format} leaked response body`);
        assert.ok(text.includes('REDACTED'), `${format} should contain redaction markers`);

        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (format === 'har') {
          const entries = (parsed.log as { entries: Array<{ request: Record<string, unknown>; response: { content: Record<string, unknown> } }> }).entries;
          assert.equal(entries.length, 2);
          assert.equal('postData' in entries[0].request, false);
          assert.equal(entries[0].response.content.text, undefined);
          assert.equal(entries[1].response.content.text, undefined);
        } else {
          const entries = parsed.entries as Array<{ requestBody: Record<string, unknown>; responseBody: Record<string, unknown> }>;
          assert.equal(entries.length, 2);
          assert.equal(entries[0].requestBody.text, undefined);
          assert.equal(entries[0].responseBody.text, undefined);
          assert.equal(entries[1].responseBody.text, undefined);
        }
      }
    });
  });

  test('includeBodies: true includes redacted bodies by default and raw secrets when redact: false', async () => {
    await withSeededDb(async db => {
      // Redacted with bodies included
      const harRedacted = await buildExportBlob({
        format: 'har',
        ids: ['ex-1', 'ex-2'],
        includeBodies: true,
        db,
      });
      const harRedactedText = await harRedacted.text();
      assert.ok(!harRedactedText.includes('super-secret-'));
      const harParsed = JSON.parse(harRedactedText) as {
        log: { entries: Array<{ request: { postData?: { text?: string } }; response: { content: { text?: string; encoding?: string } } }> };
      };
      assert.deepEqual(JSON.parse(harParsed.log.entries[0].request.postData?.text ?? '{}'), {
        username: 'alice',
        password: '[REDACTED]',
      });
      assert.deepEqual(JSON.parse(harParsed.log.entries[0].response.content.text ?? '{}'), {
        ok: true,
        api_key: '[REDACTED]',
      });
      assert.equal(harParsed.log.entries[1].response.content.encoding, undefined);
      assert.equal(harParsed.log.entries[1].response.content.text, undefined);

      // Unredacted (redact: false) with bodies included, plus small foldThresholdBytes to exercise Blob part folding
      for (const format of ['har', 'json'] as const) {
        const blob = await buildExportBlob({
          format,
          ids: ['ex-1', 'ex-2'],
          redact: false,
          includeBodies: true,
          foldThresholdBytes: 48,
          db,
        });
        const text = await blob.text();
        assert.ok(text.includes('super-secret-query'), `${format} missing unredacted query`);
        assert.ok(text.includes('super-secret-jwt'), `${format} missing unredacted Authorization`);
        assert.ok(text.includes('super-secret-cookie'), `${format} missing unredacted Cookie`);
        assert.ok(text.includes('super-secret-setcookie'), `${format} missing unredacted Set-Cookie`);
        assert.ok(text.includes('super-secret-password'), `${format} missing unredacted request body`);
        assert.ok(text.includes('super-secret-apikey'), `${format} missing unredacted response body`);
        // Valid JSON after multiple Blob folds.
        assert.doesNotThrow(() => JSON.parse(text));
      }
    });
  });
});
