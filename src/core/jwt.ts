import { base64Decode, base64Encode, utf8Decode, utf8Encode } from './bytes';

export type JwtSignAlg = 'HS256' | 'HS384' | 'HS512' | 'none' | 'keep';
export type NoneAlgVariant = 'none' | 'None' | 'NONE';

export type JwtInjectTarget =
  | { kind: 'authorization' }
  | { kind: 'header'; name: string }
  | { kind: 'cookie'; name: string };

export interface DecodedJwt {
  raw: string;
  headerRaw: string;
  payloadRaw: string;
  signatureRaw: string;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  alg: string;
}

export interface DetectedJwt {
  start: number;
  end: number;
  location: 'headers' | 'query' | 'body';
  label: string;
  decoded: DecodedJwt;
}

export interface JwtTimestamps {
  iat?: number;
  nbf?: number;
  exp?: number;
  expired: boolean;
  notYetValid: boolean;
}

const TOKEN_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_JWT_TOKEN_RE = /^[A-Za-z0-9_.-]+$/;
const RFC_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const JWT_FIND_RE = /(eyJ[A-Za-z0-9_-]{3,}\.eyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]*)(?=$|[^A-Za-z0-9_.-])/g;

const HMAC_HASH: Record<'HS256' | 'HS384' | 'HS512', 'SHA-256' | 'SHA-384' | 'SHA-512'> = {
  HS256: 'SHA-256',
  HS384: 'SHA-384',
  HS512: 'SHA-512',
};

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(segment: string): Uint8Array {
  if (segment === '') return new Uint8Array(0);
  if (!TOKEN_RE.test(segment)) throw new Error('Invalid base64url segment');
  const padLen = (4 - (segment.length % 4)) % 4;
  if (padLen === 3) throw new Error('Invalid base64url length');
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return base64Decode(padded);
}

function parseJsonObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(utf8Decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`JWT ${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function decodeJwt(token: string): DecodedJwt {
  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    throw new Error('JWT must have three dot-separated segments');
  }
  const [headerRaw, payloadRaw, signatureRaw] = parts;
  if (signatureRaw && !TOKEN_RE.test(signatureRaw)) {
    throw new Error('Invalid JWT signature segment');
  }
  const header = parseJsonObject(base64UrlDecode(headerRaw), 'header');
  const payload = parseJsonObject(base64UrlDecode(payloadRaw), 'payload');
  const alg = typeof header.alg === 'string' ? header.alg : '';
  return { raw: trimmed, headerRaw, payloadRaw, signatureRaw, header, payload, alg };
}

function findBodyOffset(raw: string): number {
  const crlf = raw.indexOf('\r\n\r\n');
  if (crlf >= 0) return crlf + 4;
  const lf = raw.indexOf('\n\n');
  if (lf >= 0) return lf + 2;
  return raw.length;
}

function describeLocation(raw: string, start: number, bodyOffset: number): { location: DetectedJwt['location']; label: string } {
  if (start >= bodyOffset) return { location: 'body', label: 'Body' };
  const lineStart = raw.lastIndexOf('\n', start - 1) + 1;
  const lineEndIdx = raw.indexOf('\n', start);
  const line = raw.slice(lineStart, lineEndIdx < 0 ? raw.length : lineEndIdx).replace(/\r$/, '');
  if (lineStart === 0) {
    return line.includes('?') ? { location: 'query', label: 'Query' } : { location: 'headers', label: 'Request-URI' };
  }
  const colon = line.indexOf(':');
  if (colon <= 0) return { location: 'headers', label: 'Header' };
  const name = line.slice(0, colon).trim();
  if (name.toLowerCase() === 'cookie') {
    const beforeToken = raw.slice(lineStart + colon + 1, start);
    const cookieMatch = /([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*[^;]*$/.exec(beforeToken);
    return { location: 'headers', label: cookieMatch ? `Cookie (${cookieMatch[1]})` : 'Cookie' };
  }
  return { location: 'headers', label: name };
}

export function findJwtsInRequest(raw: string): DetectedJwt[] {
  const found: DetectedJwt[] = [];
  const bodyOffset = findBodyOffset(raw);
  JWT_FIND_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JWT_FIND_RE.exec(raw)) !== null) {
    const token = match[1];
    const start = match.index;
    const prev = start > 0 ? raw[start - 1] : '';
    if (prev && /[A-Za-z0-9_.-]/.test(prev)) continue;
    try {
      const decoded = decodeJwt(token);
      const { location, label } = describeLocation(raw, start, bodyOffset);
      found.push({ start, end: start + token.length, location, label, decoded });
    } catch {
      // Ignore substrings matching eyJ... that are not valid JSON JWTs.
    }
  }
  return found;
}

function secretBytes(secret: string, asBase64: boolean): Uint8Array<ArrayBuffer> {
  const decoded = asBase64 ? base64Decode(secret) : utf8Encode(secret);
  return decoded.slice(0, decoded.length);
}

async function signHmac(alg: 'HS256' | 'HS384' | 'HS512', input: string, secret: string, asBase64: boolean): Promise<string> {
  const keyBytes = secretBytes(secret, asBase64);
  if (keyBytes.length === 0) throw new Error('HMAC secret cannot be empty');
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: HMAC_HASH[alg] }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, utf8Encode(input).slice());
  return base64UrlEncode(new Uint8Array(sig));
}

export async function verifyJwtHmac(token: string, secret: string, secretIsBase64 = false): Promise<boolean> {
  const decoded = decodeJwt(token);
  if (decoded.alg !== 'HS256' && decoded.alg !== 'HS384' && decoded.alg !== 'HS512') {
    throw new Error(`Unsupported verification algorithm: ${decoded.alg || 'none'}`);
  }
  const keyBytes = secretBytes(secret, secretIsBase64);
  if (keyBytes.length === 0) throw new Error('HMAC secret cannot be empty');
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: HMAC_HASH[decoded.alg] }, false, ['verify']);
  const sigBytes = base64UrlDecode(decoded.signatureRaw).slice();
  return crypto.subtle.verify('HMAC', key, sigBytes, utf8Encode(`${decoded.headerRaw}.${decoded.payloadRaw}`).slice());
}

export interface SignJwtOptions {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  alg: JwtSignAlg;
  noneVariant?: NoneAlgVariant;
  secret?: string;
  secretIsBase64?: boolean;
  existingSignature?: string;
}

export async function signJwt(opts: SignJwtOptions): Promise<string> {
  const nextHeader: Record<string, unknown> = { ...opts.header };
  if (opts.alg === 'none') {
    nextHeader.alg = opts.noneVariant ?? 'none';
  } else if (opts.alg !== 'keep') {
    nextHeader.alg = opts.alg;
  }
  const headerSeg = base64UrlEncode(utf8Encode(JSON.stringify(nextHeader)));
  const payloadSeg = base64UrlEncode(utf8Encode(JSON.stringify(opts.payload)));
  const signingInput = `${headerSeg}.${payloadSeg}`;

  if (opts.alg === 'none') return `${signingInput}.`;
  if (opts.alg === 'keep') {
    const existingSig = opts.existingSignature ?? '';
    if (existingSig && !TOKEN_RE.test(existingSig)) {
      throw new Error('Invalid JWT signature segment');
    }
    return `${signingInput}.${existingSig}`;
  }

  const sig = await signHmac(opts.alg, signingInput, opts.secret ?? '', Boolean(opts.secretIsBase64));
  return `${signingInput}.${sig}`;
}

export function extractJwtTimestamps(payload: Record<string, unknown>, nowSec = Math.floor(Date.now() / 1000)): JwtTimestamps {
  const iat = typeof payload.iat === 'number' && Number.isFinite(payload.iat) ? payload.iat : undefined;
  const nbf = typeof payload.nbf === 'number' && Number.isFinite(payload.nbf) ? payload.nbf : undefined;
  const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined;
  return {
    iat,
    nbf,
    exp,
    expired: exp !== undefined && exp <= nowSec,
    notYetValid: nbf !== undefined && nbf > nowSec,
  };
}

function updateContentLengthHeader(raw: string): string {
  const sep = raw.includes('\r\n') ? '\r\n' : '\n';
  const splitIdx = raw.indexOf(sep + sep);
  if (splitIdx < 0) return raw;
  const head = raw.slice(0, splitIdx);
  const body = raw.slice(splitIdx + sep.length * 2);
  const byteLen = utf8Encode(body).length;
  const lines = head.split(sep);
  let changed = false;
  const nextLines = lines.map((line, i) => {
    if (i === 0) return line;
    if (/^content-length\s*:/i.test(line)) {
      changed = true;
      return `${line.slice(0, line.indexOf(':') + 1)} ${byteLen}`;
    }
    return line;
  });
  return changed ? `${nextLines.join(sep)}${sep}${sep}${body}` : raw;
}

export function replaceJwtSpan(raw: string, start: number, end: number, nextToken: string): string {
  if (/[\r\n\0]/.test(nextToken)) throw new Error('Invalid JWT token characters');
  const bodyOffset = findBodyOffset(raw);
  const nextRaw = raw.slice(0, start) + nextToken + raw.slice(end);
  return start >= bodyOffset ? updateContentLengthHeader(nextRaw) : nextRaw;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function injectJwtIntoRequest(raw: string, token: string, target: JwtInjectTarget): string {
  if (!SAFE_JWT_TOKEN_RE.test(token)) throw new Error('Invalid JWT token');
  const sep = raw.includes('\r\n') ? '\r\n' : '\n';
  const splitIdx = raw.indexOf(sep + sep);
  const hasBlank = splitIdx >= 0;
  const head = hasBlank ? raw.slice(0, splitIdx) : raw.replace(/(?:\r\n|\n)+$/, '');
  const body = hasBlank ? raw.slice(splitIdx + sep.length * 2) : '';
  const lines = head ? head.split(sep) : ['GET / HTTP/1.1'];
  if (lines.length === 0) lines.push('GET / HTTP/1.1');

  if (target.kind === 'authorization' || target.kind === 'header') {
    const headerName = target.kind === 'authorization' ? 'Authorization' : target.name.trim();
    if (!RFC_TOKEN_RE.test(headerName)) throw new Error('Invalid header name');
    const headerValue = target.kind === 'authorization' ? `Bearer ${token}` : token;
    const idx = lines.findIndex((line, i) => i > 0 && line.toLowerCase().startsWith(`${headerName.toLowerCase()}:`));
    const newLine = `${headerName}: ${headerValue}`;
    if (idx > 0) lines[idx] = newLine;
    else lines.push(newLine);
  } else {
    const cookieName = target.name.trim();
    if (!RFC_TOKEN_RE.test(cookieName)) throw new Error('Invalid cookie name');
    const idx = lines.findIndex((line, i) => i > 0 && /^cookie\s*:/i.test(line));
    if (idx > 0) {
      const colon = lines[idx].indexOf(':');
      const existing = lines[idx].slice(colon + 1).trim();
      const pattern = new RegExp(`(^|;\\s*)${escapeRegExp(cookieName)}=[^;]*`);
      const nextCookie = pattern.test(existing)
        ? existing.replace(pattern, (_match, prefix: string) => `${prefix}${cookieName}=${token}`)
        : existing ? `${existing}; ${cookieName}=${token}` : `${cookieName}=${token}`;
      lines[idx] = `Cookie: ${nextCookie}`;
    } else {
      lines.push(`Cookie: ${cookieName}=${token}`);
    }
  }

  return `${lines.join(sep)}${sep}${sep}${body}`;
}
