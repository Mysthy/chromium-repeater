import type { BodyInfo, BodyRecord, BodyState, Exchange } from '../../shared/model';

/**
 * Exchange plus additive fields. PROPOSED shared-contract addition (src/shared/model.ts):
 * `wireStatus?: number` - status seen on the wire (responseReceivedExtraInfo.statusCode) when it differs
 * from `status` (e.g. 304 revalidation surfaced to the page as 200).
 */
export type CapturedExchange = Exchange & { wireStatus?: number };

export type BodyPart = 'request' | 'response';
export type BodyReadResult =
  | { ok: true; size: number; bodyId: string }
  | { ok: false; state: BodyState; reason: string };

export type CorrelatorAction =
  | { type: 'upsert'; exchange: CapturedExchange }
  /** Additive: body bytes the correlator already has (CDP postData) that the writer must store. */
  | { type: 'store-body'; exchangeId: string; part: BodyPart; bodyId: string; data: Uint8Array; mimeType?: string }
  | { type: 'read-response-body'; exchangeId: string; sessionId?: string; requestId: string; expectedSize: number }
  | { type: 'read-request-body'; exchangeId: string; sessionId?: string; requestId: string };

/** What capture sources write into. Implemented by the storage writer. */
export interface CaptureSink {
  upsert(exchange: CapturedExchange): void;
  storeBody(body: BodyRecord): void;
}

export const bodyInfo = (state: BodyState, reason?: string): BodyInfo =>
  reason === undefined ? { state } : { state, reason };

/** Copy that later mutation of the live row cannot change. Header arrays are replaced, never mutated. */
export function snapshot(ex: CapturedExchange): CapturedExchange {
  return {
    ...ex,
    flags: [...ex.flags],
    requestBody: { ...ex.requestBody },
    responseBody: { ...ex.responseBody },
    ...(ex.context ? { context: { ...ex.context } } : {}),
    ...(ex.gap ? { gap: { ...ex.gap } } : {}),
  };
}

export function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ''; }
}

export function originOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  } catch { /* Chrome omitted a usable origin. */ }
}

export function addFlag(ex: CapturedExchange, flag: CapturedExchange['flags'][number]): void {
  if (!ex.flags.includes(flag)) ex.flags.push(flag);
}
