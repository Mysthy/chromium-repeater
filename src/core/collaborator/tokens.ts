/**
 * PURE token / payload generation and correlation for the Collaborator scaffold (§9). No chrome.*, DOM, network
 * or I/O, and no ambient randomness: the RNG is INJECTED so tests are deterministic.
 *
 * A payload is a unique DNS label minted under a base domain: `<token>.<base>`. The user pastes the host (or token)
 * into a request; when a (future) external interaction server reports that the host was contacted, the correlation
 * map resolves the token back to the request context that produced it.
 */
import type { OobInteraction } from './types';

/** Deterministic-in-tests random source: returns a float in [0, 1), like Math.random. */
export type Rng = () => number;

/** Characters allowed in a payload label: DNS-safe (lowercase alnum), unambiguous and case-insensitive. */
export const TOKEN_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const DEFAULT_TOKEN_LENGTH = 14;

/** A payload host under a base domain, plus the request context it was minted for. */
export interface GeneratedPayload {
  /** The random label (no dots). */
  token: string;
  /** The full payload host `<token>.<base>` (lowercased). */
  host: string;
  /** When it was minted (ms epoch), from the injected clock. */
  createdAt: number;
  /** Free-form note about the request this payload was embedded into (e.g. "Repeater tab 3"). */
  context?: string;
}

/** Build a token of `length` chars from the injected RNG. Pure given a pure RNG. */
export function generateToken(rng: Rng, length: number = DEFAULT_TOKEN_LENGTH): string {
  const n = Math.max(1, Math.trunc(length));
  let out = '';
  for (let i = 0; i < n; i++) {
    const idx = Math.floor(rng() * TOKEN_ALPHABET.length) % TOKEN_ALPHABET.length;
    out += TOKEN_ALPHABET[idx < 0 ? 0 : idx];
  }
  return out;
}

/**
 * Compose `<token>.<base>`. The base is normalized (trimmed, lowercased, leading/trailing dots removed). When no
 * base is given a documented placeholder is used so the scaffold still produces a visibly non-routable host.
 */
export const PLACEHOLDER_BASE_DOMAIN = 'oob.invalid';

export function buildPayloadHost(token: string, baseDomain: string | undefined): string {
  const base = normalizeBaseDomain(baseDomain) || PLACEHOLDER_BASE_DOMAIN;
  return `${token.toLowerCase()}.${base}`;
}

/** Trim, lowercase, and strip leading/trailing dots. Returns '' when nothing usable remains. */
export function normalizeBaseDomain(baseDomain: string | undefined): string {
  return (baseDomain ?? '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
}

export interface GeneratePayloadOptions {
  rng: Rng;
  baseDomain?: string;
  now: number;
  context?: string;
  length?: number;
}

/** Mint one payload: a fresh token, its host under the base domain, the clock reading and an optional context. */
export function generatePayload(opts: GeneratePayloadOptions): GeneratedPayload {
  const token = generateToken(opts.rng, opts.length);
  const payload: GeneratedPayload = {
    token,
    host: buildPayloadHost(token, opts.baseDomain),
    createdAt: opts.now,
  };
  if (opts.context !== undefined) payload.context = opts.context;
  return payload;
}

/**
 * Correlates a polled interaction's host/token back to the request context that generated the payload. Keyed by the
 * lowercased token so an interaction reporting either the bare token or the full `<token>.<base>` host resolves.
 */
export class CorrelationMap {
  private readonly byToken = new Map<string, GeneratedPayload>();

  /** Remember a minted payload. A repeated token overwrites the older record. */
  register(payload: GeneratedPayload): void {
    this.byToken.set(payload.token.toLowerCase(), payload);
  }

  /** Resolve by the bare token. */
  resolveToken(token: string): GeneratedPayload | undefined {
    return this.byToken.get(token.trim().toLowerCase());
  }

  /** Resolve by a contacted host (`<token>.<base>` or a deeper subdomain of it) or a bare token. */
  resolveHost(host: string): GeneratedPayload | undefined {
    const clean = host.trim().toLowerCase().replace(/\.+$/, '');
    if (!clean) return undefined;
    const direct = this.byToken.get(clean);
    if (direct) return direct;
    // The leftmost label of a payload host is the token; also handles attacker-prefixed subdomains.
    const labels = clean.split('.');
    for (const label of labels) {
      const hit = this.byToken.get(label);
      if (hit) return hit;
    }
    return undefined;
  }

  /** Resolve the context string for an interaction (by its token, then its host). */
  resolve(interaction: Pick<OobInteraction, 'token' | 'host'>): GeneratedPayload | undefined {
    return this.resolveToken(interaction.token) ?? this.resolveHost(interaction.host);
  }

  /** Every payload registered so far, newest first. */
  payloads(): GeneratedPayload[] {
    return [...this.byToken.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Forget every registered payload. */
  clear(): void {
    this.byToken.clear();
  }

  get size(): number {
    return this.byToken.size;
  }
}
