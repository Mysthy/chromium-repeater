/**
 * PURE MD5 (RFC 1321). Web Crypto does not expose MD5, so the Decoder carries its own implementation. Operates on
 * bytes, returns the 16-byte digest; the caller renders it as hex. No DOM, chrome.* or framework globals.
 */

const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

// K[i] = floor(2^32 * abs(sin(i + 1))), precomputed once as unsigned 32-bit words.
const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);

const rotl = (x: number, c: number): number => ((x << c) | (x >>> (32 - c))) >>> 0;
const add = (a: number, b: number): number => (a + b) >>> 0;

export function md5(bytes: Uint8Array): Uint8Array {
  const originalBits = bytes.length * 8;
  // Pad: append 0x80, then zeros, until length ≡ 56 (mod 64), then the 64-bit little-endian bit length.
  const paddedLen = (((bytes.length + 8) >>> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLen);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  // 64-bit length, little-endian. Lengths over 2^32 bits are not expected in this tool, but spill the high word too.
  const lenLo = originalBits >>> 0;
  const lenHi = Math.floor(originalBits / 4294967296) >>> 0;
  for (let i = 0; i < 4; i++) msg[paddedLen - 8 + i] = (lenLo >>> (8 * i)) & 0xff;
  for (let i = 0; i < 4; i++) msg[paddedLen - 4 + i] = (lenHi >>> (8 * i)) & 0xff;

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const m = new Int32Array(16);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      m[i] = msg[j] | (msg[j + 1] << 8) | (msg[j + 2] << 16) | (msg[j + 3] << 24);
    }
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      f = add(add(add(f, a), K[i]), m[g] >>> 0);
      a = d; d = c; c = b;
      b = add(b, rotl(f, S[i]));
    }
    a0 = add(a0, a); b0 = add(b0, b); c0 = add(c0, c); d0 = add(d0, d);
  }

  const out = new Uint8Array(16);
  for (const [i, word] of [a0, b0, c0, d0].entries()) {
    out[i * 4] = word & 0xff;
    out[i * 4 + 1] = (word >>> 8) & 0xff;
    out[i * 4 + 2] = (word >>> 16) & 0xff;
    out[i * 4 + 3] = (word >>> 24) & 0xff;
  }
  return out;
}
