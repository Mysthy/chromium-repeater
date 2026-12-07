/**
 * Raw-transport bridge (§11) — OFFLINE SCAFFOLD, feature-flagged.
 *
 * WHAT THIS IS NOT: raw-socket transport (HTTP request smuggling, raw HTTP/2, the single-packet attack) is
 * IMPOSSIBLE from the Chrome extension sandbox. It requires a SEPARATE native-messaging host binary installed
 * outside the Web Store — a large, out-of-band deliverable that does NOT ship with this extension. A dev-only
 * reference host lives under tools/native-host and only echoes a stub response; it does NOT smuggle anything.
 *
 * WHAT THIS IS: the skeleton that, behind Settings.rawTransportEnabled, talks to such a host over
 * chrome.runtime.connectNative(). It is written to DEGRADE GRACEFULLY: when the flag is off, the API is
 * unavailable, or no host is installed, every call resolves to a clean status instead of throwing or crashing
 * the service worker. The wire messages are shaped and validated by the pure core/rawtransport/protocol.
 */
import { base64Decode } from '../../core/bytes';
import {
  decodeRawResponse, encodeRawRequest, isValidRawSendResponse, MAX_TIMEOUT_MS,
} from '../../core/rawtransport/protocol';
import { RAW_HOST_NAME, type RawCapability, type RawSendOutcome, type RawUnavailableReason } from '../../shared/rawtransport';
import type { Settings } from '../../shared/settings';

export { RAW_HOST_NAME } from '../../shared/rawtransport';
export type { RawCapability, RawSendOutcome, RawUnavailableReason } from '../../shared/rawtransport';

/** How long to wait for a host to prove it is alive during a capability probe. */
const PROBE_TIMEOUT_MS = 1500;
/** Default overall deadline for a send when the caller does not specify one. */
const DEFAULT_SEND_TIMEOUT_MS = 15_000;

/** The slice of a native port the bridge uses; a factory lets tests inject a fake. */
export interface NativePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (message: unknown) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}

export interface RawTransportDeps {
  getSettings: () => Pick<Settings, 'rawTransportEnabled'>;
  /** Defaults to chrome.runtime.connectNative; overridden in tests. Returning/throwing both map to "not installed". */
  connectNative?: (name: string) => NativePort;
  /** The last native-messaging disconnect reason, if any (defaults to chrome.runtime.lastError). */
  lastError?: () => string | undefined;
  genId?: () => string;
}

export interface RawSendParams {
  host: string;
  port: number;
  tls: boolean;
  /** Base64 of the exact request bytes. */
  rawBase64: string;
  timeoutMs?: number;
  http2?: boolean;
  singlePacket?: boolean;
}

function hasConnectNative(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.runtime && typeof chrome.runtime.connectNative === 'function';
}

export class RawTransportBridge {
  private readonly getSettings: () => Pick<Settings, 'rawTransportEnabled'>;
  private readonly connectNative?: (name: string) => NativePort;
  private readonly lastError: () => string | undefined;
  private readonly genId: () => string;

  constructor(deps: RawTransportDeps) {
    this.getSettings = deps.getSettings;
    // Only wire the real connectNative when it exists, so tests in a non-chrome env get a clean 'unsupported'.
    this.connectNative = deps.connectNative
      ?? (hasConnectNative() ? (name: string) => chrome.runtime.connectNative(name) as unknown as NativePort : undefined);
    this.lastError = deps.lastError
      ?? (() => (typeof chrome !== 'undefined' ? chrome.runtime?.lastError?.message : undefined));
    this.genId = deps.genId ?? (() => crypto.randomUUID());
  }

  /** Why the bridge is unavailable, or null when it should be reachable. Never throws. */
  private unavailable(): { reason: RawUnavailableReason } | null {
    if (!this.getSettings().rawTransportEnabled) return { reason: 'disabled' };
    if (!this.connectNative) return { reason: 'unsupported' };
    return null;
  }

  /**
   * Check whether a native host is reachable. Opens a port and waits briefly: an early disconnect (the common
   * case when no host is installed) resolves to 'not-installed'; staying open resolves to available. Never throws.
   */
  async capability(): Promise<RawCapability> {
    const blocked = this.unavailable();
    if (blocked) return { available: false, reason: blocked.reason };

    let port: NativePort;
    try {
      port = this.connectNative!(RAW_HOST_NAME);
    } catch (error) {
      return { available: false, reason: 'not-installed', detail: errText(error) };
    }

    return await new Promise<RawCapability>(resolve => {
      let settled = false;
      const finish = (result: RawCapability) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { port.disconnect(); } catch { /* already gone */ }
        resolve(result);
      };
      const timer = setTimeout(() => finish({ available: true }), PROBE_TIMEOUT_MS);
      port.onDisconnect.addListener(() => finish({ available: false, reason: 'not-installed', detail: this.lastError() }));
      port.onMessage.addListener(() => finish({ available: true }));
    });
  }

  /**
   * Send one raw request through the host and resolve with the outcome. SCAFFOLD: a real host would open the
   * socket and smuggle; the reference stub only echoes a canned response. Resolves (never rejects) with a clean
   * status when the flag is off, the API is missing, no host is installed, the input is invalid, or the host errs.
   */
  async send(params: RawSendParams): Promise<RawSendOutcome> {
    const blocked = this.unavailable();
    if (blocked) return { ok: false, reason: blocked.reason };

    let message: ReturnType<typeof encodeRawRequest>;
    try {
      message = encodeRawRequest({
        id: this.genId(),
        host: params.host,
        port: params.port,
        tls: !!params.tls,
        bytes: base64Decode(params.rawBase64),
        timeoutMs: params.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
        http2: params.http2,
        singlePacket: params.singlePacket,
      });
    } catch (error) {
      return { ok: false, reason: 'error', error: errText(error) };
    }

    let port: NativePort;
    try {
      port = this.connectNative!(RAW_HOST_NAME);
    } catch (error) {
      return { ok: false, reason: 'not-installed', detail: errText(error) };
    }

    return await new Promise<RawSendOutcome>(resolve => {
      let settled = false;
      const finish = (outcome: RawSendOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { port.disconnect(); } catch { /* already gone */ }
        resolve(outcome);
      };
      const timer = setTimeout(
        () => finish({ ok: false, reason: 'error', error: 'Timed out waiting for the native host.' }),
        Math.min(MAX_TIMEOUT_MS, (params.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS) + 1000),
      );
      port.onDisconnect.addListener(() => finish({ ok: false, reason: 'not-installed', detail: this.lastError() }));
      port.onMessage.addListener(raw => {
        if (!isValidRawSendResponse(raw)) {
          finish({ ok: false, reason: 'error', error: 'Malformed response from the native host.' });
          return;
        }
        if ((raw as { id?: unknown }).id !== message.id) {
          finish({ ok: false, reason: 'error', error: 'The native host answered a different request id.' });
          return;
        }
        try {
          const decoded = decodeRawResponse(raw);
          finish({ ok: true, rawBase64: raw.rawBase64!, ...(decoded.timing ? { timing: decoded.timing } : {}) });
        } catch (error) {
          finish({ ok: false, reason: 'error', error: errText(error) });
        }
      });
      try {
        port.postMessage(message);
      } catch (error) {
        finish({ ok: false, reason: 'not-installed', detail: errText(error) });
      }
    });
  }
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
