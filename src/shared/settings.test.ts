import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings, mimeAllowed, SETTINGS_STORAGE_KEY } from './settings';

test('applies defaults, preserves false and empty overrides, clamps malformed and fractional limits', () => {
  assert.equal(SETTINGS_STORAGE_KEY, 'settings');
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings({}), DEFAULT_SETTINGS);
  const s = mergeSettings({ maxExchanges: -50, metadataRetentionDays: 2.9, maxConcurrentBodyReads: Infinity,
    maxBodyBytes: NaN, bodyMimeAllowlist: [], redactExportsByDefault: false, cdpMaxTotalBufferSize: 40 });
  assert.equal(s.maxExchanges, 1);
  assert.equal(s.metadataRetentionDays, 2);
  assert.equal(s.maxConcurrentBodyReads, 2);
  assert.equal(s.maxBodyBytes, 5 * 1024 ** 2);
  assert.equal(s.cdpMaxResourceBufferSize, 40);
  assert.deepEqual(s.bodyMimeAllowlist, []);
  assert.equal(s.redactExportsByDefault, false);
  assert.notEqual(mergeSettings().scope.include, DEFAULT_SETTINGS.scope.include);
});
test('MIME allowlist handles parameters, structured suffixes and wildcards', () => {
  for (const mime of ['TEXT/PLAIN; charset=utf-8', 'application/json', 'application/vnd.test+json', 'application/xhtml+xml',
    'application/javascript', 'application/x-www-form-urlencoded', 'application/graphql', 'multipart/form-data; boundary=test']) {
    assert.ok(mimeAllowed(mime, DEFAULT_SETTINGS.bodyMimeAllowlist), mime);
  }
  assert.ok(!mimeAllowed('image/png', DEFAULT_SETTINGS.bodyMimeAllowlist));
  assert.ok(!mimeAllowed(undefined, ['*/*']));
});
