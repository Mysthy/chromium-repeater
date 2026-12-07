import assert from 'node:assert/strict';
import { test } from 'vitest';
import { base64Encode } from './bytes';
import { decodeJwt, forgeEmbeddedJwk, signJwt, verifyJwt, type AsymmetricAlg } from './jwt';

const subtle = crypto.subtle;

function pem(der: ArrayBuffer, label: string): string {
  const b64 = base64Encode(new Uint8Array(der));
  return `-----BEGIN ${label}-----\n${(b64.match(/.{1,64}/g) ?? [b64]).join('\n')}\n-----END ${label}-----`;
}

async function keyPair(genParams: RsaHashedKeyGenParams | EcKeyGenParams): Promise<{ priv: string; pub: string; jwk: string }> {
  const pair = await subtle.generateKey(genParams, true, ['sign', 'verify']) as CryptoKeyPair;
  const [priv, pub, jwk] = await Promise.all([
    subtle.exportKey('pkcs8', pair.privateKey),
    subtle.exportKey('spki', pair.publicKey),
    subtle.exportKey('jwk', pair.privateKey),
  ]);
  return { priv: pem(priv, 'PRIVATE KEY'), pub: pem(pub, 'PUBLIC KEY'), jwk: JSON.stringify(jwk) };
}

const RSA = (hash: string): RsaHashedKeyGenParams => ({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash });
const PSS = (hash: string): RsaHashedKeyGenParams => ({ name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash });
const EC = (namedCurve: string): EcKeyGenParams => ({ name: 'ECDSA', namedCurve });

const CASES: { alg: AsymmetricAlg; gen: RsaHashedKeyGenParams | EcKeyGenParams }[] = [
  { alg: 'RS256', gen: RSA('SHA-256') },
  { alg: 'RS512', gen: RSA('SHA-512') },
  { alg: 'PS256', gen: PSS('SHA-256') },
  { alg: 'ES256', gen: EC('P-256') },
  { alg: 'ES512', gen: EC('P-521') },
];

test('asymmetric sign/verify round-trips for RS/PS/ES from PEM', async () => {
  for (const { alg, gen } of CASES) {
    const { priv, pub } = await keyPair(gen);
    const token = await signJwt({ header: { typ: 'JWT' }, payload: { sub: 'x', n: 1 }, alg, privateKey: priv });
    assert.equal(decodeJwt(token).alg, alg, alg);
    assert.equal(await verifyJwt(token, pub, alg), true, `${alg} should verify`);

    const tampered = token.replace(/\.[^.]+$/, '.' + 'A'.repeat(10));
    assert.equal(await verifyJwt(tampered, pub, alg).catch(() => false), false, `${alg} tampered must fail`);
  }
});

test('a JWK private key signs just like its PEM', async () => {
  const { jwk, pub } = await keyPair(RSA('SHA-256'));
  const token = await signJwt({ header: { typ: 'JWT' }, payload: { sub: 'jwk' }, alg: 'RS256', privateKey: jwk });
  assert.equal(await verifyJwt(token, pub, 'RS256'), true);
});

test('signJwt rejects an asymmetric alg with no key', async () => {
  await assert.rejects(() => signJwt({ header: {}, payload: {}, alg: 'RS256' }), /private key/i);
});

test('embedded-JWK forgery self-signs and verifies against its own header jwk', async () => {
  const forged = await forgeEmbeddedJwk({ typ: 'JWT' }, 'attacker');
  assert.equal(forged.header.alg, 'RS256');
  const jwk = (forged.header as { jwk: Record<string, unknown> }).jwk;
  assert.equal(jwk.kid, 'attacker');

  const token = await signJwt({ header: forged.header, payload: { admin: true }, alg: 'RS256', privateKey: forged.privateKeyPem });
  assert.equal(await verifyJwt(token, JSON.stringify(jwk), 'RS256'), true);
  assert.equal((decodeJwt(token).header as { jwk?: unknown }).jwk !== undefined, true);
});

test('alg-confusion token (HS256 keyed with the public PEM) verifies as HMAC', async () => {
  const { pub } = await keyPair(RSA('SHA-256'));
  const token = await signJwt({ header: { typ: 'JWT' }, payload: { admin: true }, alg: 'HS256', secret: pub });
  assert.equal(decodeJwt(token).alg, 'HS256');
  // A server that trusts the token's alg and uses the public key as an HMAC secret is fooled...
  assert.equal(await verifyJwt(token, pub, 'HS256'), true);
  // ...but a verifier that expects RS256 rejects the confused token (CWE-347).
  assert.equal(await verifyJwt(token, pub, 'RS256'), false);
});
