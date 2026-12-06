import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  buildPayloadHost, CorrelationMap, DEFAULT_TOKEN_LENGTH, generatePayload, generateToken,
  normalizeBaseDomain, PLACEHOLDER_BASE_DOMAIN, TOKEN_ALPHABET, type Rng,
} from './tokens';

/** A deterministic RNG cycling through the supplied values. */
function seqRng(values: number[]): Rng {
  let i = 0;
  return () => values[i++ % values.length];
}

test('generateToken is deterministic for a given rng and length', () => {
  const a = generateToken(seqRng([0, 0.5, 0.99]), 6);
  const b = generateToken(seqRng([0, 0.5, 0.99]), 6);
  assert.equal(a, b);
  assert.equal(a.length, 6);
  for (const ch of a) assert.ok(TOKEN_ALPHABET.includes(ch), `${ch} not in alphabet`);
  assert.equal(generateToken(() => 0).length, DEFAULT_TOKEN_LENGTH);
});

test('generateToken maps rng extremes into the alphabet without overflow', () => {
  assert.equal(generateToken(() => 0, 3), TOKEN_ALPHABET[0].repeat(3));
  // 0.999… stays within the last index, never off the end.
  assert.equal(generateToken(() => 0.9999999, 3), TOKEN_ALPHABET[TOKEN_ALPHABET.length - 1].repeat(3));
});

test('normalizeBaseDomain trims, lowercases and strips stray dots', () => {
  assert.equal(normalizeBaseDomain('  .Example.COM. '), 'example.com');
  assert.equal(normalizeBaseDomain(undefined), '');
  assert.equal(normalizeBaseDomain('...'), '');
});

test('buildPayloadHost composes <token>.<base> and falls back to the placeholder', () => {
  assert.equal(buildPayloadHost('abc', 'oob.example.com'), 'abc.oob.example.com');
  assert.equal(buildPayloadHost('ABC', undefined), `abc.${PLACEHOLDER_BASE_DOMAIN}`);
  assert.equal(buildPayloadHost('abc', '   '), `abc.${PLACEHOLDER_BASE_DOMAIN}`);
});

test('generatePayload captures token, host, clock and optional context', () => {
  const payload = generatePayload({ rng: seqRng([0.1, 0.2, 0.3]), baseDomain: 'x.test', now: 1000, context: 'Repeater 3', length: 3 });
  assert.equal(payload.createdAt, 1000);
  assert.equal(payload.context, 'Repeater 3');
  assert.equal(payload.host, `${payload.token}.x.test`);
  assert.equal(payload.token.length, 3);
  // No context key when none supplied.
  const bare = generatePayload({ rng: () => 0, now: 5, length: 4 });
  assert.equal('context' in bare, false);
});

test('CorrelationMap resolves by token, by host and by attacker-prefixed subdomain', () => {
  const map = new CorrelationMap();
  const payload = generatePayload({ rng: () => 0, baseDomain: 'oob.test', now: 1, length: 8, context: 'ctx-A' });
  map.register(payload);

  assert.equal(map.resolveToken(payload.token)?.context, 'ctx-A');
  assert.equal(map.resolveToken(payload.token.toUpperCase())?.context, 'ctx-A');
  assert.equal(map.resolveHost(payload.host)?.context, 'ctx-A');
  assert.equal(map.resolveHost(`${payload.host}.`)?.context, 'ctx-A');
  assert.equal(map.resolveHost(`data.${payload.host}`)?.context, 'ctx-A');
  assert.equal(map.resolve({ token: payload.token, host: 'unknown.test' })?.context, 'ctx-A');
  assert.equal(map.resolveHost('nope.example.com'), undefined);
  assert.equal(map.resolveToken('missing'), undefined);
});

test('CorrelationMap lists payloads newest-first and reports size', () => {
  const map = new CorrelationMap();
  const first = generatePayload({ rng: () => 0, now: 10, length: 4 });
  const second = generatePayload({ rng: () => 0.5, now: 20, length: 4 });
  map.register(first);
  map.register(second);
  assert.equal(map.size, 2);
  assert.deepEqual(map.payloads().map(p => p.createdAt), [20, 10]);
});
