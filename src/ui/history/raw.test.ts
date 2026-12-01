import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { parseRequest } from '../../core/http/parse';
import type { BodyState } from '../../shared/model';
import { exchange } from '../../test/exchange';
import {
  bodyStateBadge,
  buildRepeaterRequest,
  buildRepeaterRequestRaw,
  buildRepeaterTarget,
  buildRepeaterTitle,
  buildRequestRaw,
  buildResponseRaw,
  collectSensitiveHeaders,
  explainBodyState,
  formatHeaderProvenance,
  secretFieldKey,
} from './raw';

describe('raw HTTP formatting', () => {
  test('builds request and response text preserving header order, case, and duplicates', () => {
    const ex = exchange({
      method: 'POST',
      url: 'https://api.example.test/v1/submit?dry=1',
      httpVersion: 'HTTP/1.1',
      requestHeaders: [
        { name: 'Host', value: 'api.example.test' },
        { name: 'X-Tag', value: 'first' },
        { name: 'x-tag', value: 'second' },
      ],
      status: 200,
      statusText: 'OK',
      responseHeaders: [
        { name: 'Set-Cookie', value: 'a=1; Path=/' },
        { name: 'Set-Cookie', value: 'b=2; HttpOnly' },
        { name: 'Content-Type', value: 'text/plain' },
      ],
    });

    const reqText = buildRequestRaw(ex, utf8Encode('hello=world'));
    assert.equal(
      reqText,
      'POST /v1/submit?dry=1 HTTP/1.1\r\nHost: api.example.test\r\nX-Tag: first\r\nx-tag: second\r\n\r\nhello=world',
    );

    const resText = buildResponseRaw(ex, utf8Encode('ok'));
    assert.equal(
      resText,
      'HTTP/1.1 200 OK\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; HttpOnly\r\nContent-Type: text/plain\r\n\r\nok',
    );
  });

  test('renders binary placeholder for non-text request and response bodies', () => {
    const binary = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xff);
    const ex = exchange({ method: 'PUT', url: 'https://example.test/upload', status: 200, statusText: 'OK' });

    const reqText = buildRequestRaw(ex, binary);
    assert.ok(reqText.endsWith('\r\n\r\n<binary 6 bytes>'));

    const resText = buildResponseRaw(ex, binary);
    assert.ok(resText.endsWith('\r\n\r\n<binary 6 bytes>'));
  });

  test('masks sensitive headers and cookie values by default with per-field reveal', () => {
    const ex = exchange({
      requestHeaders: [
        { name: 'Host', value: 'example.test' },
        { name: 'Authorization', value: 'Bearer secret-jwt' },
        { name: 'Cookie', value: 'session=abc123; theme=dark' },
        { name: 'X-Api-Key', value: 'key-999' },
      ],
      responseHeaders: [
        { name: 'Set-Cookie', value: 'sid=topsecret; HttpOnly' },
        { name: 'Set-Cookie', value: 'csrf=tokenval; Path=/' },
      ],
    });

    const reqMasked = buildRequestRaw(ex, undefined, { redactSecrets: true });
    assert.ok(reqMasked.includes('Authorization: [REDACTED]'));
    assert.ok(reqMasked.includes('Cookie: session=[REDACTED]; theme=[REDACTED]'));
    assert.ok(reqMasked.includes('X-Api-Key: [REDACTED]'));
    assert.ok(!reqMasked.includes('secret-jwt'));
    assert.ok(!reqMasked.includes('abc123'));

    // Reveal only Authorization (index 1); Cookie & X-Api-Key stay masked.
    const revealed = new Set([secretFieldKey('request', 1)]);
    const reqPartial = buildRequestRaw(ex, undefined, { redactSecrets: true, revealedKeys: revealed });
    assert.ok(reqPartial.includes('Authorization: Bearer secret-jwt'));
    assert.ok(reqPartial.includes('Cookie: session=[REDACTED]; theme=[REDACTED]'));
    assert.ok(reqPartial.includes('X-Api-Key: [REDACTED]'));

    // Reveal only first Set-Cookie (index 0); second Set-Cookie remains masked.
    const resFields = collectSensitiveHeaders(ex.responseHeaders ?? [], 'response');
    assert.equal(resFields.length, 2);
    const resPartial = buildResponseRaw(ex, undefined, {
      redactSecrets: true,
      revealedKeys: new Set([resFields[0].key]),
    });
    assert.ok(resPartial.includes('Set-Cookie: sid=topsecret; HttpOnly'));
    assert.ok(resPartial.includes('Set-Cookie: csrf=[REDACTED]; Path=/'));
  });

  test('buildRepeaterRequestRaw produces valid parseRequest output, strips H2 pseudo-headers, and decodes text body', () => {
    const ex = exchange({
      method: 'POST',
      url: 'https://app.example.test:8443/api/login?next=%2F',
      httpVersion: 'h2',
      requestHeaders: [
        { name: ':method', value: 'POST' },
        { name: ':authority', value: 'app.example.test:8443' },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'X-Dup', value: '1' },
        { name: 'X-Dup', value: '2' },
      ],
    });

    const raw = buildRepeaterRequestRaw(ex, utf8Encode('{"user":"alice"}'));
    const parsed = parseRequest(raw);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.method, 'POST');
    assert.equal(parsed.value.target, '/api/login?next=%2F');
    assert.equal(parsed.value.version, 'HTTP/1.1');
    assert.deepEqual(parsed.value.headers, [
      { name: 'Host', value: 'app.example.test:8443' },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Dup', value: '1' },
      { name: 'X-Dup', value: '2' },
    ]);
    assert.deepEqual(parsed.value.body, utf8Encode('{"user":"alice"}'));

    assert.deepEqual(buildRepeaterTarget(ex.url), {
      scheme: 'https',
      host: 'app.example.test',
      port: 8443,
    });
    assert.equal(buildRepeaterTitle(ex), 'POST /api/login');
  });

  test('formats header provenance and explains every BodyState', () => {
    assert.equal(formatHeaderProvenance('cdp-extra'), 'Headers as reported by Chrome (CDP extra info)');
    assert.equal(formatHeaderProvenance('cdp'), 'Headers as reported by Chrome (CDP)');
    assert.equal(formatHeaderProvenance('webRequest'), 'Headers as reported by Chrome (webRequest)');
    assert.equal(formatHeaderProvenance('none'), 'Headers unavailable');
    assert.equal(formatHeaderProvenance(undefined), 'Headers unavailable');

    const states: BodyState[] = [
      'none', 'pending', 'captured', 'skipped-out-of-scope', 'skipped-mime',
      'skipped-too-large', 'skipped-budget', 'unavailable-redirect', 'unavailable-evicted',
      'unavailable-webrequest', 'unavailable-cache', 'error', 'evicted-lru',
    ];
    for (const state of states) {
      const explanation = explainBodyState({ state, size: 1024 });
      assert.ok(explanation.length > 0);
      assert.ok(bodyStateBadge(state).length > 0);
    }
    assert.ok(explainBodyState({ state: 'unavailable-redirect' }).includes('3xx'));
    assert.ok(explainBodyState({ state: 'unavailable-webrequest' }).includes('webRequest'));
  });

  test('buildRepeaterRequest removes Content-Length and adds a visible note for uncaptured and binary bodies', () => {
    // 1. Uncaptured body (skipped-too-large) with Content-Length header
    const skippedEx = exchange({
      method: 'POST',
      url: 'https://api.example.test/upload',
      requestHeaders: [
        { name: 'Host', value: 'api.example.test' },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Content-Length', value: '7340032' },
      ],
      requestBody: { state: 'skipped-too-large', size: 7_340_032 },
    });
    const skippedBuilt = buildRepeaterRequest(skippedEx, undefined);
    assert.equal(skippedBuilt.bodyOmitted, true);
    assert.equal(skippedBuilt.contentLengthAdjusted, true);
    assert.ok(skippedBuilt.note && skippedBuilt.note.includes('not captured'));
    assert.ok(!/content-length/i.test(skippedBuilt.raw));
    const skippedParsed = parseRequest(skippedBuilt.raw);
    assert.equal(skippedParsed.ok, true);
    if (skippedParsed.ok) {
      assert.deepEqual(skippedParsed.warnings, []);
    }

    // 2. Binary body with Content-Length header
    const binary = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xff);
    const binEx = exchange({
      method: 'PUT',
      url: 'https://api.example.test/avatar.png',
      requestHeaders: [
        { name: 'Host', value: 'api.example.test' },
        { name: 'Content-Type', value: 'image/png' },
        { name: 'Content-Length', value: '6' },
      ],
      requestBody: { state: 'captured', size: 6 },
    });
    const binBuilt = buildRepeaterRequest(binEx, binary);
    assert.equal(binBuilt.bodyOmitted, true);
    assert.equal(binBuilt.contentLengthAdjusted, true);
    assert.ok(binBuilt.note && binBuilt.note.includes('Binary'));
    assert.ok(!/content-length/i.test(binBuilt.raw));
    const binParsed = parseRequest(binBuilt.raw);
    assert.equal(binParsed.ok, true);
    if (binParsed.ok) {
      assert.deepEqual(binParsed.warnings, []);
      assert.equal(binParsed.value.body.byteLength, 0);
    }

    // 3. Truncated text body -> updates Content-Length to captured UTF-8 byte length + note
    const truncEx = exchange({
      method: 'POST',
      url: 'https://api.example.test/log',
      requestHeaders: [
        { name: 'Host', value: 'api.example.test' },
        { name: 'Content-Length', value: '50000' },
      ],
      requestBody: { state: 'captured', size: 5, truncated: true },
    });
    const truncBuilt = buildRepeaterRequest(truncEx, utf8Encode('hello'));
    assert.equal(truncBuilt.bodyOmitted, false);
    assert.equal(truncBuilt.contentLengthAdjusted, true);
    assert.ok(truncBuilt.note && truncBuilt.note.includes('truncated'));
    assert.ok(truncBuilt.raw.includes('Content-Length: 5'));
    const truncParsed = parseRequest(truncBuilt.raw);
    assert.equal(truncParsed.ok, true);
    if (truncParsed.ok) {
      assert.deepEqual(truncParsed.warnings, []);
      assert.deepEqual(truncParsed.value.body, utf8Encode('hello'));
    }

    // 4. Full captured text body with mismatched Content-Length -> updates Content-Length to exact byte length
    const mismatchEx = exchange({
      method: 'POST',
      url: 'https://api.example.test/utf8',
      requestHeaders: [
        { name: 'Host', value: 'api.example.test' },
        { name: 'Content-Length', value: '999' },
      ],
      requestBody: { state: 'captured', size: 12 },
    });
    const utf8Body = utf8Encode('привет'); // 12 UTF-8 bytes
    const mismatchBuilt = buildRepeaterRequest(mismatchEx, utf8Body);
    assert.equal(mismatchBuilt.contentLengthAdjusted, true);
    assert.ok(mismatchBuilt.raw.includes('Content-Length: 12'));
    const mismatchParsed = parseRequest(mismatchBuilt.raw);
    assert.equal(mismatchParsed.ok, true);
    if (mismatchParsed.ok) {
      assert.deepEqual(mismatchParsed.warnings, []);
    }

    // 5. Full captured text body with matching Content-Length -> untouched, no note
    const okEx = exchange({
      method: 'POST',
      url: 'https://api.example.test/ok',
      requestHeaders: [
        { name: 'Host', value: 'api.example.test' },
        { name: 'Content-Length', value: '7' },
      ],
      requestBody: { state: 'captured', size: 7 },
    });
    const okBuilt = buildRepeaterRequest(okEx, utf8Encode('{"a":1}'));
    assert.equal(okBuilt.bodyOmitted, false);
    assert.equal(okBuilt.contentLengthAdjusted, false);
    assert.equal(okBuilt.note, undefined);
    assert.ok(okBuilt.raw.includes('Content-Length: 7'));

    // 6. Uncaptured body in buildRequestRaw / buildResponseRaw includes visible note
    const rawView = buildRequestRaw(skippedEx, undefined);
    assert.ok(rawView.includes('<body not captured:'));
  });

  test('buildRepeaterTarget rejects invalid URLs and non-http(s) schemes instead of falling back to https://localhost', () => {
    assert.throws(() => buildRepeaterTarget(''), /empty/i);
    assert.throws(() => buildRepeaterTarget('not a valid url'), /invalid/i);
    assert.throws(() => buildRepeaterTarget('chrome://settings'), /protocol/i);
    assert.throws(() => buildRepeaterTarget('file:///etc/passwd'), /protocol/i);
    assert.throws(() => buildRepeaterTarget('javascript:alert(1)'), /protocol/i);
    assert.throws(() => buildRepeaterTarget('ftp://example.test/file'), /protocol/i);

    assert.deepEqual(buildRepeaterTarget('http://example.test/path'), {
      scheme: 'http',
      host: 'example.test',
    });
    assert.deepEqual(buildRepeaterTarget('https://[::1]:8443/v1'), {
      scheme: 'https',
      host: '[::1]',
      port: 8443,
    });
  });

  test('splits newline-joined Set-Cookie headers into separate lines with per-line masking and reveal', () => {
    const ex = exchange({
      status: 200,
      statusText: 'OK',
      responseHeaders: [
        { name: 'Set-Cookie', value: 'sid=secret-1; Path=/; HttpOnly\ncsrf=secret-2; SameSite=Lax\r\npref=dark' },
        { name: 'Content-Type', value: 'text/plain' },
      ],
    });

    const unmasked = buildResponseRaw(ex, utf8Encode('ok'));
    assert.equal(
      unmasked,
      [
        'HTTP/1.1 200 OK',
        'Set-Cookie: sid=secret-1; Path=/; HttpOnly',
        'Set-Cookie: csrf=secret-2; SameSite=Lax',
        'Set-Cookie: pref=dark',
        'Content-Type: text/plain',
        '',
        'ok',
      ].join('\r\n'),
    );

    const masked = buildResponseRaw(ex, utf8Encode('ok'), { redactSecrets: true });
    assert.ok(masked.includes('Set-Cookie: sid=[REDACTED]; Path=/; HttpOnly\r\n'));
    assert.ok(masked.includes('Set-Cookie: csrf=[REDACTED]; SameSite=Lax\r\n'));
    assert.ok(masked.includes('Set-Cookie: pref=[REDACTED]\r\n'));
    assert.ok(!masked.includes('secret-1'));
    assert.ok(!masked.includes('secret-2'));

    const fields = collectSensitiveHeaders(ex.responseHeaders ?? [], 'response');
    assert.equal(fields.length, 3);
    const revealedSecond = buildResponseRaw(ex, utf8Encode('ok'), {
      redactSecrets: true,
      revealedKeys: new Set([fields[1].key]),
    });
    assert.ok(revealedSecond.includes('Set-Cookie: sid=[REDACTED]; Path=/; HttpOnly\r\n'));
    assert.ok(revealedSecond.includes('Set-Cookie: csrf=secret-2; SameSite=Lax\r\n'));
    assert.ok(revealedSecond.includes('Set-Cookie: pref=[REDACTED]\r\n'));
  });
});
