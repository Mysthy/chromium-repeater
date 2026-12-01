import assert from 'node:assert/strict';
import { test } from 'vitest';
import { base64Encode, utf8Encode } from './bytes';
import {
  base64UrlDecode,
  base64UrlEncode,
  decodeJwt,
  extractJwtTimestamps,
  findJwtsInRequest,
  injectJwtIntoRequest,
  replaceJwtSpan,
  signJwt,
  verifyJwtHmac,
} from './jwt';

test('base64UrlEncode and base64UrlDecode handle URL-safe alphabet and missing padding', () => {
  const bytes = new Uint8Array([251, 255, 191, 63, 128]);
  const encoded = base64UrlEncode(bytes);
  assert.ok(!encoded.includes('+') && !encoded.includes('/') && !encoded.includes('='));
  assert.deepEqual(base64UrlDecode(encoded), bytes);
  assert.deepEqual(base64UrlDecode(''), new Uint8Array(0));
  assert.throws(() => base64UrlDecode('a'));
  assert.throws(() => base64UrlDecode('bad*chars'));
});

test('signJwt, decodeJwt, and verifyJwtHmac round-trip HS256, HS384, HS512, and base64 secrets', async () => {
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { sub: '42', role: 'admin', iat: 1700000000 };

  const token = await signJwt({ header, payload, alg: 'HS256', secret: 'super-secret' });
  const decoded = decodeJwt(token);
  assert.equal(decoded.alg, 'HS256');
  assert.deepEqual(decoded.payload, payload);
  assert.equal(await verifyJwtHmac(token, 'super-secret'), true);
  assert.equal(await verifyJwtHmac(token, 'wrong-secret'), false);

  const b64Secret = base64Encode(utf8Encode('raw-binary-secret'));
  const token512 = await signJwt({ header, payload, alg: 'HS512', secret: b64Secret, secretIsBase64: true });
  assert.equal(decodeJwt(token512).alg, 'HS512');
  assert.equal(await verifyJwtHmac(token512, b64Secret, true), true);
});

test('signJwt supports none algorithm variants and keep-signature tampering', async () => {
  const noneTok = await signJwt({
    header: { typ: 'JWT' },
    payload: { admin: true },
    alg: 'none',
    noneVariant: 'None',
  });
  assert.ok(noneTok.endsWith('.'));
  assert.equal(decodeJwt(noneTok).alg, 'None');
  await assert.rejects(() => verifyJwtHmac(noneTok, 'secret'));

  const kept = await signJwt({
    header: { alg: 'RS256' },
    payload: { user: 'alice' },
    alg: 'keep',
    existingSignature: 'origSig123',
  });
  assert.ok(kept.endsWith('.origSig123'));
  assert.equal(decodeJwt(kept).alg, 'RS256');
});

test('findJwtsInRequest locates tokens across headers, cookies, query string, and body', async () => {
  const tokA = await signJwt({ header: { alg: 'HS256' }, payload: { k: 'auth' }, alg: 'HS256', secret: 's1' });
  const tokB = await signJwt({ header: { alg: 'HS256' }, payload: { k: 'cookie' }, alg: 'HS256', secret: 's1' });
  const tokC = await signJwt({ header: { alg: 'HS256' }, payload: { k: 'body' }, alg: 'HS256', secret: 's1' });

  const raw =
    `POST /cb?token=${tokA} HTTP/1.1\r\n` +
    'Host: example.com\r\n' +
    `Authorization: Bearer ${tokA}\r\n` +
    `Cookie: theme=dark; session=${tokB}\r\n` +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${JSON.stringify({ jwt: tokC }).length}\r\n\r\n` +
    JSON.stringify({ jwt: tokC });

  const detected = findJwtsInRequest(raw);
  assert.equal(detected.length, 4);
  assert.equal(detected[0].location, 'query');
  assert.equal(detected[0].label, 'Query');
  assert.equal(detected[1].label, 'Authorization');
  assert.equal(detected[2].label, 'Cookie (session)');
  assert.equal(detected[3].location, 'body');

  const updated = replaceJwtSpan(raw, detected[3].start, detected[3].end, `${tokC}xx`);
  assert.ok(updated.includes(`Content-Length: ${JSON.stringify({ jwt: `${tokC}xx` }).length}\r\n`));
});

test('injectJwtIntoRequest sets or replaces Authorization, custom header, and Cookie targets', async () => {
  const tok = await signJwt({ header: { alg: 'HS256' }, payload: { sub: '1' }, alg: 'HS256', secret: 's' });
  const base = 'GET /api HTTP/1.1\r\nHost: example.com\r\nCookie: a=1; jwt=old\r\n\r\n';

  const withBearer = injectJwtIntoRequest(base, tok, { kind: 'authorization' });
  assert.ok(withBearer.includes(`Authorization: Bearer ${tok}\r\n`));
  const replacedBearer = injectJwtIntoRequest(withBearer, 'eyJNEW.eyJNEW.sig', { kind: 'authorization' });
  assert.equal(replacedBearer.match(/Authorization:/g)?.length, 1);
  assert.ok(replacedBearer.includes('Authorization: Bearer eyJNEW.eyJNEW.sig\r\n'));

  const withHeader = injectJwtIntoRequest(base, tok, { kind: 'header', name: 'X-Access-Token' });
  assert.ok(withHeader.includes(`X-Access-Token: ${tok}\r\n`));

  const withCookieUpdated = injectJwtIntoRequest(base, tok, { kind: 'cookie', name: 'jwt' });
  assert.ok(withCookieUpdated.includes(`Cookie: a=1; jwt=${tok}\r\n`));

  const withCookieAppended = injectJwtIntoRequest(base, tok, { kind: 'cookie', name: 'sid' });
  assert.ok(withCookieAppended.includes(`Cookie: a=1; jwt=old; sid=${tok}\r\n`));
});

test('extractJwtTimestamps flags expired and not-yet-valid numeric claims', () => {
  const now = 1700000100;
  assert.deepEqual(extractJwtTimestamps({ iat: 1700000000, exp: 1700000050 }, now), {
    iat: 1700000000,
    nbf: undefined,
    exp: 1700000050,
    expired: true,
    notYetValid: false,
  });
  assert.deepEqual(extractJwtTimestamps({ nbf: 1700000200, exp: 1700000500 }, now), {
    iat: undefined,
    nbf: 1700000200,
    exp: 1700000500,
    expired: false,
    notYetValid: true,
  });
});

test('jwt hardening rejects CRLF injection, invalid kept signatures, and handles $ in cookie names', async () => {
  await assert.rejects(() =>
    signJwt({
      header: { alg: 'RS256' },
      payload: { sub: '1' },
      alg: 'keep',
      existingSignature: 'bad\r\nsig',
    }),
  );

  const base = 'GET /api HTTP/1.1\r\nHost: example.com\r\nCookie: $&tok=old; a=1\r\n\r\n';
  assert.throws(() => injectJwtIntoRequest(base, 'eyJa.eyJb.sig\r\nX-Evil: 1', { kind: 'authorization' }));
  assert.throws(() => replaceJwtSpan(base, 0, 3, 'BAD\r\nLINE'));

  const replaced = injectJwtIntoRequest(base, 'eyJa.eyJb.sig', { kind: 'cookie', name: '$&tok' });
  assert.ok(replaced.includes('Cookie: $&tok=eyJa.eyJb.sig; a=1\r\n'));
});
