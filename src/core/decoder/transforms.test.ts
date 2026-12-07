import assert from 'node:assert/strict';
import { test } from 'vitest';
import { utf8Decode, utf8Encode } from '../bytes';
import { CODECS, getCodec, runPipeline, smartDecode, type CodecId, type PipelineStep } from './transforms';

const text = (bytes: Uint8Array | null): string => (bytes === null ? '<null>' : utf8Decode(bytes));

async function enc(id: CodecId, input: string): Promise<string> {
  return text(await getCodec(id)!.encode(utf8Encode(input)));
}
async function dec(id: CodecId, input: string): Promise<string> {
  return text(await getCodec(id)!.decode(utf8Encode(input)));
}

test('text codecs round-trip and produce the expected encodings', async () => {
  assert.equal(await enc('url', 'a b/c?=&é'), 'a%20b%2Fc%3F%3D%26%C3%A9');
  assert.equal(await dec('url', 'a%20b%2Fc%3F%3D%26%C3%A9'), 'a b/c?=&é');
  assert.equal(await enc('html', '<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(await dec('html', '&lt;p&gt;&#65;&#x42;&nbsp;&copy;&amp;'), '<p>AB ©&');
  assert.equal(await enc('base64', 'hello'), 'aGVsbG8=');
  assert.equal(await dec('base64', 'aGVsbG8='), 'hello');
  assert.equal(await enc('base64url', '>>>'), 'Pj4-');
  assert.equal(await dec('base64url', 'Pj4-'), '>>>');
  assert.equal(await enc('hex', 'AB'), '4142');
  assert.equal(await dec('hex', '41 42:43'), 'ABC');
});

test('invalid input rejects instead of guessing', async () => {
  await assert.rejects(async () => getCodec('url')!.decode(utf8Encode('%ZZ')));
  await assert.rejects(async () => getCodec('hex')!.decode(utf8Encode('abc')));
  assert.throws(() => getCodec('md5')!.decode(new Uint8Array()));
});

test('gzip and deflate round-trip through the stream codecs', async () => {
  for (const id of ['gzip', 'deflate', 'deflate-raw'] as const) {
    const codec = getCodec(id)!;
    const original = utf8Encode('payload '.repeat(50));
    const packed = await codec.encode(original);
    assert.ok(packed.length < original.length, `${id} should compress`);
    assert.deepEqual(await codec.decode(packed), original);
  }
});

test('hash codecs are one-way and match known digests', async () => {
  assert.equal(await enc('md5', 'abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(await enc('sha1', 'abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(await enc('sha256', 'abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.ok(CODECS.filter(c => c.kind === 'hash').every(c => c.oneWay));
});

test('runPipeline chains stages and stops at the first failure', async () => {
  const steps: PipelineStep[] = [
    { codec: 'base64', direction: 'encode' },
    { codec: 'url', direction: 'encode' },
  ];
  const results = await runPipeline(utf8Encode('a/b'), steps);
  assert.equal(results.length, 2);
  assert.equal(text(results[0].bytes), 'YS9i');
  assert.equal(text(results[1].bytes), 'YS9i'.replace('/', '%2F'));

  const broken = await runPipeline(utf8Encode('zz'), [
    { codec: 'hex', direction: 'decode' },
    { codec: 'base64', direction: 'encode' },
  ] satisfies PipelineStep[]);
  assert.ok(broken[0].error);
  assert.equal(broken[0].bytes, null);
  assert.equal(broken[1].bytes, null);
  assert.match(broken[1].error ?? '', /earlier stage/);
});

test('smartDecode peels one recognizable layer and returns null when nothing fits', async () => {
  assert.equal((await smartDecode(utf8Encode('%41%42')))?.codec, 'url');
  assert.equal(text((await smartDecode(utf8Encode('%41%42')))?.bytes ?? null), 'AB');
  assert.equal((await smartDecode(utf8Encode('&amp;')))?.codec, 'html');
  assert.equal((await smartDecode(utf8Encode('aGVsbG8=')))?.codec, 'base64');
  assert.equal(await smartDecode(utf8Encode('plain text here')), null);
});

test('a hash step stored with direction "decode" still hashes (one-way codecs ignore direction)', async () => {
  const [stage] = await runPipeline(utf8Encode('abc'), [{ codec: 'sha256', direction: 'decode' }]);
  assert.equal(stage!.error, undefined);
  assert.equal(text(stage!.bytes), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('gzip decode refuses output beyond MAX_DECODED_BYTES (decompression bomb)', async () => {
  const { MAX_DECODED_BYTES } = await import('./transforms');
  const bomb = await getCodec('gzip')!.encode(new Uint8Array(MAX_DECODED_BYTES + 1024));
  assert.ok(bomb.length < 100_000);
  const [stage] = await runPipeline(bomb, [{ codec: 'gzip', direction: 'decode' }]);
  assert.equal(stage!.bytes, null);
  assert.match(stage!.error ?? '', /exceeds/);
});

test('smartDecode prefers hex over base64url and does not turn plain words into binary garbage', async () => {
  const hex = await smartDecode(utf8Encode('48656c6c6f'));
  assert.equal(hex?.codec, 'hex');
  assert.equal(text(hex!.bytes), 'Hello');
  assert.equal(await smartDecode(utf8Encode('admin123')), null);
});
