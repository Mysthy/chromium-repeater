const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export const utf8Encode = (text: string): Uint8Array => encoder.encode(text);
export const utf8Decode = (bytes: Uint8Array): string => decoder.decode(bytes);

export function base64Encode(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let chunk = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i] * 65536 + (bytes[i + 1] ?? 0) * 256 + (bytes[i + 2] ?? 0);
    chunk += alphabet[n >>> 18] + alphabet[(n >>> 12) & 63]
      + (i + 1 < bytes.length ? alphabet[(n >>> 6) & 63] : '=')
      + (i + 2 < bytes.length ? alphabet[n & 63] : '=');
    if (chunk.length >= 16384) {
      chunks.push(chunk);
      chunk = '';
    }
  }
  return chunks.join('') + chunk;
}

export function base64Decode(text: string): Uint8Array {
  const s = text.replace(/[ \t\r\n]/g, '');
  const pad = s.endsWith('==') ? 2 : Number(s.endsWith('='));
  if (s.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(s.slice(0, s.length - pad))) {
    throw new Error('Invalid base64');
  }
  const out = new Uint8Array(s.length / 4 * 3 - pad);
  for (let i = 0, j = 0; i < s.length; i += 4) {
    const n = (alphabet.indexOf(s[i]) << 18) | (alphabet.indexOf(s[i + 1]) << 12)
      | (Math.max(0, alphabet.indexOf(s[i + 2])) << 6) | Math.max(0, alphabet.indexOf(s[i + 3]));
    out[j++] = n >>> 16;
    if (j < out.length) out[j++] = n >>> 8;
    if (j < out.length) out[j++] = n;
  }
  return out;
}

export function isProbablyText(bytes: Uint8Array): boolean {
  if (bytes.some(b => b < 32 && b !== 9 && b !== 10 && b !== 13)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function hexdump(bytes: Uint8Array, opts: { width?: number; maxBytes?: number } = {}): string {
  const width = Math.min(256, Math.max(1, Math.floor(opts.width ?? 16) || 16));
  const length = Math.min(bytes.length, opts.maxBytes ?? bytes.length);
  const lines: string[] = [];
  for (let offset = 0; offset < length; offset += width) {
    const row = bytes.subarray(offset, Math.min(length, offset + width));
    const hex = Array.from(row, b => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(row, b => b >= 32 && b < 127 ? String.fromCharCode(b) : '.').join('');
    lines.push(offset.toString(16).padStart(8, '0') + '  ' + hex.padEnd(width * 3 - 1) + '  |' + ascii + '|');
  }
  return lines.join('\n');
}
