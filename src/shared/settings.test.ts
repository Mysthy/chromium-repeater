import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings, mimeAllowed, SETTINGS_BOUNDS, SETTINGS_STORAGE_KEY, type Settings } from './settings';

const MiB = 1024 ** 2;

test('applies defaults, preserves false and empty overrides, clamps malformed and fractional limits', () => {
  assert.equal(SETTINGS_STORAGE_KEY, 'settings');
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings({}), DEFAULT_SETTINGS);
  const s = mergeSettings({ maxExchanges: -50, metadataRetentionDays: 2.9, maxConcurrentBodyReads: Infinity,
    maxBodyBytes: NaN, bodyMimeAllowlist: [], redactExportsByDefault: false, cdpMaxTotalBufferSize: 40 });
  assert.equal(s.maxExchanges, 1);
  assert.equal(s.metadataRetentionDays, 2);
  assert.equal(s.maxConcurrentBodyReads, 2);
  assert.equal(s.maxBodyBytes, 5 * MiB);
  assert.equal(s.cdpMaxResourceBufferSize, 40);
  assert.deepEqual(s.bodyMimeAllowlist, []);
  assert.equal(s.redactExportsByDefault, false);
  assert.notEqual(mergeSettings().scope.include, DEFAULT_SETTINGS.scope.include);
});
test('documented defaults', () => {
  assert.deepEqual({ ...DEFAULT_SETTINGS, scope: undefined, bodyMimeAllowlist: undefined }, {
    language: 'auto',
    scope: undefined, bodyMimeAllowlist: undefined, bodiesOnlyInScope: true, maxBodyBytes: 5 * MiB, bodyBudgetBytes: 64 * MiB,
    maxConcurrentBodyReads: 2, maxExchanges: 50000, maxBodyStoreBytes: 512 * MiB, metadataRetentionDays: 30,
    cdpMaxResourceBufferSize: 10 * MiB, cdpMaxTotalBufferSize: 100 * MiB, searchMaxBytesPerBody: MiB, searchMaxTotalBytes: 64 * MiB,
    redactExportsByDefault: true, matchReplaceRules: [], collaborator: { serverUrl: '', baseDomain: '' },
    execServer: { url: '', token: '' }, rawTransportEnabled: false,
  });
});
test('execServer config normalizes the URL to an origin and trims the token defensively', () => {
  assert.deepEqual(mergeSettings({ execServer: { url: '', token: '' } }).execServer, { url: '', token: '' });
  const ok = mergeSettings({ execServer: { url: 'http://127.0.0.1:8732/jobs/', token: '  abc123  ' } }).execServer;
  assert.deepEqual(ok, { url: 'http://127.0.0.1:8732', token: 'abc123' });
  // Non-http(s) schemes are rejected; a non-string token/config collapses to empty.
  assert.deepEqual(mergeSettings({ execServer: { url: 'ftp://x/', token: 5 } } as never).execServer, { url: '', token: '' });
  assert.deepEqual(mergeSettings({ execServer: 'x' } as never).execServer, { url: '', token: '' });
});
test('collaborator config validates URL and base domain defensively', () => {
  assert.deepEqual(mergeSettings({ collaborator: { serverUrl: '', baseDomain: '' } }).collaborator, { serverUrl: '', baseDomain: '' });
  const ok = mergeSettings({ collaborator: { serverUrl: 'https://oob.example.com/', baseDomain: '.OOB.Example.com.' } }).collaborator;
  assert.deepEqual(ok, { serverUrl: 'https://oob.example.com', baseDomain: 'oob.example.com' });
  // javascript: and bare hosts are rejected; non-dotted / malformed domains are dropped.
  const bad = mergeSettings({ collaborator: { serverUrl: 'javascript:alert(1)', baseDomain: 'not a domain' } } as never).collaborator;
  assert.deepEqual(bad, { serverUrl: '', baseDomain: '' });
  assert.deepEqual(mergeSettings({ collaborator: 'x' } as never).collaborator, { serverUrl: '', baseDomain: '' });
});
test('language setting accepts auto/en/ru and falls back to auto for invalid values', () => {
  assert.equal(mergeSettings({ language: 'ru' }).language, 'ru');
  assert.equal(mergeSettings({ language: 'en' }).language, 'en');
  assert.equal(mergeSettings({ language: 'auto' }).language, 'auto');
  assert.equal(mergeSettings({ language: 'de' as unknown as Settings['language'] }).language, 'auto');
  assert.equal(mergeSettings({ language: 123 as unknown as Settings['language'] }).language, 'auto');
  assert.equal(mergeSettings({ language: null as unknown as Settings['language'] }).language, 'auto');
});
test('every numeric setting is clamped to its [min, max] bounds', () => {
  assert.deepEqual(SETTINGS_BOUNDS.maxConcurrentBodyReads, [1, 8]);
  assert.deepEqual(SETTINGS_BOUNDS.metadataRetentionDays, [1, 3650]);
  for (const key of Object.keys(SETTINGS_BOUNDS) as (keyof typeof SETTINGS_BOUNDS)[]) {
    const [min, max] = SETTINGS_BOUNDS[key];
    assert.ok(min >= 1 && max > min && Number.isSafeInteger(max), key);
    assert.ok(DEFAULT_SETTINGS[key] >= min && DEFAULT_SETTINGS[key] <= max, 'default ' + key);
    // Raise every limit together so that the cross-field constraints do not mask the individual bounds.
    const high = mergeSettings({ [key]: max * 10, bodyBudgetBytes: max * 10, searchMaxTotalBytes: max * 10, cdpMaxTotalBufferSize: max * 10 });
    assert.ok(high[key] <= max, key + ' upper');
    assert.equal(mergeSettings({ [key]: 0 })[key] >= min, true, key + ' lower');
    assert.equal(mergeSettings({ [key]: -1e9 })[key] >= min, true, key + ' negative');
    assert.equal(mergeSettings({ [key]: Number.MAX_SAFE_INTEGER })[key] <= max, true, key + ' huge');
  }
  assert.equal(mergeSettings({ maxConcurrentBodyReads: 100 }).maxConcurrentBodyReads, 8);
  assert.equal(mergeSettings({ maxConcurrentBodyReads: 0 }).maxConcurrentBodyReads, 1);
  assert.equal(mergeSettings({ metadataRetentionDays: 99999 }).metadataRetentionDays, 3650);
  assert.equal(mergeSettings({ metadataRetentionDays: 0 }).metadataRetentionDays, 1);
  assert.equal(mergeSettings({ cdpMaxTotalBufferSize: 2 ** 40, cdpMaxResourceBufferSize: 2 ** 40 }).cdpMaxTotalBufferSize, 0x7fffffff);
  assert.equal(mergeSettings({ maxExchanges: '5' as unknown as number }).maxExchanges, DEFAULT_SETTINGS.maxExchanges);
  assert.equal(mergeSettings({ maxExchanges: 7.9 }).maxExchanges, 7);
});
test('cross-field constraints: a single item never exceeds its total budget', () => {
  let s = mergeSettings({ bodyBudgetBytes: MiB });
  assert.equal(s.maxBodyBytes, MiB);
  s = mergeSettings({ maxBodyBytes: 100 * MiB, bodyBudgetBytes: 10 * MiB });
  assert.equal(s.maxBodyBytes, 10 * MiB);
  assert.equal(s.bodyBudgetBytes, 10 * MiB);
  s = mergeSettings({ maxBodyBytes: 3 * MiB, bodyBudgetBytes: 10 * MiB });
  assert.deepEqual([s.maxBodyBytes, s.bodyBudgetBytes], [3 * MiB, 10 * MiB]);
  s = mergeSettings({ searchMaxTotalBytes: 100, searchMaxBytesPerBody: 5000 });
  assert.deepEqual([s.searchMaxBytesPerBody, s.searchMaxTotalBytes], [100, 100]);
  s = mergeSettings({ searchMaxTotalBytes: 100 });
  assert.equal(s.searchMaxBytesPerBody, 100);
  s = mergeSettings({ cdpMaxResourceBufferSize: 50 * MiB, cdpMaxTotalBufferSize: 20 * MiB });
  assert.deepEqual([s.cdpMaxResourceBufferSize, s.cdpMaxTotalBufferSize], [20 * MiB, 20 * MiB]);
  s = mergeSettings({ cdpMaxTotalBufferSize: 40 });
  assert.equal(s.cdpMaxResourceBufferSize, 40);
  for (const input of [{}, { bodyBudgetBytes: 1 }, { maxBodyBytes: 1e12 }, { searchMaxTotalBytes: 1 }, { cdpMaxTotalBufferSize: 1 }]) {
    const m = mergeSettings(input);
    assert.ok(m.maxBodyBytes <= m.bodyBudgetBytes);
    assert.ok(m.searchMaxBytesPerBody <= m.searchMaxTotalBytes);
    assert.ok(m.cdpMaxResourceBufferSize <= m.cdpMaxTotalBufferSize);
  }
});
test('invalid scope rules are dropped, valid ones are trimmed and normalized', () => {
  const good = { enabled: true, protocol: 'https', host: '  example.com  ', port: 443, pathPrefix: '/api' };
  const bad = [null, 'x', 5, [], {}, { ...good, enabled: 'yes' }, { ...good, protocol: 'ftp' }, { ...good, host: '' }, { ...good, host: '   ' },
    { ...good, host: 5 }, { ...good, port: 0 }, { ...good, port: 65536 }, { ...good, port: 1.5 }, { ...good, port: '80' }, { ...good, pathPrefix: 5 }];
  const s = mergeSettings({ scope: { include: [good, ...bad, { enabled: false, protocol: 'any', host: '*', extra: 1 }], exclude: bad } } as unknown as Partial<Settings>);
  assert.deepEqual(s.scope.include, [good, { enabled: false, protocol: 'any', host: '*' }].map((r, i) => i === 0 ? { ...r, host: 'example.com' } : r));
  assert.deepEqual(s.scope.exclude, []);
  assert.deepEqual(mergeSettings({ scope: 'x' } as unknown as Partial<Settings>).scope, { include: [], exclude: [] });
  assert.deepEqual(mergeSettings({ scope: { include: 'x', exclude: {} } } as unknown as Partial<Settings>).scope, { include: [], exclude: [] });
});
test('defaults are deeply frozen and merged settings never share mutable state with them', () => {
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.scope));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.scope.include));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.scope.exclude));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.bodyMimeAllowlist));
  assert.throws(() => { DEFAULT_SETTINGS.maxExchanges = 1; });
  assert.throws(() => { DEFAULT_SETTINGS.bodyMimeAllowlist.push('x/y'); });
  assert.throws(() => { DEFAULT_SETTINGS.scope.include.push({ enabled: true, protocol: 'any', host: '*' }); });
  const a = mergeSettings(), b = mergeSettings();
  assert.ok(!Object.isFrozen(a));
  assert.notEqual(a.scope, b.scope);
  assert.notEqual(a.scope.include, b.scope.include);
  assert.notEqual(a.bodyMimeAllowlist, b.bodyMimeAllowlist);
  assert.notEqual(a.bodyMimeAllowlist, DEFAULT_SETTINGS.bodyMimeAllowlist);
  a.bodyMimeAllowlist.push('x/y');
  a.scope.include.push({ enabled: true, protocol: 'any', host: '*' });
  a.maxExchanges = 3;
  assert.equal(mergeSettings().bodyMimeAllowlist.includes('x/y'), false);
  assert.equal(mergeSettings().scope.include.length, 0);
  assert.equal(DEFAULT_SETTINGS.maxExchanges, 50000);
});
test('MIME allowlist handles parameters, structured suffixes and wildcards', () => {
  for (const mime of ['TEXT/PLAIN; charset=utf-8', 'application/json', 'application/vnd.test+json', 'application/xhtml+xml',
    'application/javascript', 'application/x-www-form-urlencoded', 'application/graphql', 'multipart/form-data; boundary=test']) {
    assert.ok(mimeAllowed(mime, DEFAULT_SETTINGS.bodyMimeAllowlist), mime);
  }
  assert.ok(!mimeAllowed('image/png', DEFAULT_SETTINGS.bodyMimeAllowlist));
  assert.ok(!mimeAllowed(undefined, ['*/*']));
});
