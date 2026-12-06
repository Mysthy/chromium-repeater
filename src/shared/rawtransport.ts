/**
 * Serializable raw-transport (§11) types shared between the service worker and the UI (JSON-safe).
 *
 * These describe the bridge's status as seen by the UI, not the host wire protocol (that lives in the pure
 * core/rawtransport/protocol). Raw transport is an OFFLINE SCAFFOLD: it needs a separate native-messaging host
 * binary installed outside the Web Store, so in practice the capability resolves to one of the unavailable
 * reasons below until such a host is installed.
 */
import type { RawTiming } from '../core/rawtransport/protocol';

/** The native-messaging host name both the extension bridge and a host's manifest must agree on. */
export const RAW_HOST_NAME = 'com.chromium_repeater.raw_host';

export type RawUnavailableReason =
  /** The experimental feature flag is off. */
  | 'disabled'
  /** chrome.runtime.connectNative is not available in this context. */
  | 'unsupported'
  /** No native host answered (the common case: the host binary is not installed). */
  | 'not-installed';

export type RawCapability =
  | { available: true }
  | { available: false; reason: RawUnavailableReason; detail?: string };

export type RawSendOutcome =
  | { ok: true; rawBase64: string; timing?: RawTiming }
  | { ok: false; reason: RawUnavailableReason; detail?: string }
  | { ok: false; reason: 'error'; error: string };
