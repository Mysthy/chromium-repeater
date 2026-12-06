/**
 * PURE types for the Collaborator / out-of-band (OOB) interaction scaffold (§9). No chrome.*, DOM, network or I/O.
 *
 * A real Burp-Collaborator-style feature needs an EXTERNAL interaction server (a public DNS/HTTP/SMTP listener that
 * records who resolved or hit a unique payload host) which cannot run offline inside a browser extension. These
 * types describe the client-side seam only: the token/payload shapes the UI generates, the interaction records a
 * future provider would return, and the provider interface an online build would implement. The shipped provider
 * (`offline-provider.ts`) is never configured and polls nothing — see that file.
 */

/** Out-of-band channel an interaction arrived on. */
export type OobKind = 'dns' | 'http' | 'smtp';

/** One recorded out-of-band interaction a (future) external server would report back from a poll. */
export interface OobInteraction {
  /** Stable id for the interaction (dedupe key), assigned by whoever creates the record. */
  id: string;
  /** The payload token this interaction hit (the random label we handed out). */
  token: string;
  /** The full payload host that was contacted, e.g. `<token>.<base>`. */
  host: string;
  kind: OobKind;
  /** When the interaction was observed (ms epoch). */
  at: number;
  /** Remote source that triggered it (IP / resolver), already redacted/truncated by the caller. Optional. */
  source?: string;
  /** Short extra detail (query type, request line…), already truncated. Optional. */
  detail?: string;
}

/** Optional Collaborator configuration. Both fields empty/undefined ⇒ the feature is disabled (offline). */
export interface CollaboratorConfig {
  /** Base URL of the external interaction server that a future online provider would poll. */
  serverUrl?: string;
  /** Base domain under which payload hosts are minted (`<token>.<baseDomain>`). */
  baseDomain?: string;
}

/**
 * The seam a future online build implements. The offline scaffold ships a provider whose `isConfigured` is false
 * and whose `poll()` resolves to `[]` — it never touches the network.
 */
export interface CollaboratorProvider {
  /** True only when a real external server is wired up. The offline provider returns false. */
  readonly isConfigured: boolean;
  /** Remember a handed-out token so a later poll can be correlated to it. No I/O in the offline provider. */
  register(token: string): void;
  /** Fetch new interactions. The offline provider resolves to an empty list and performs no network calls. */
  poll(): Promise<OobInteraction[]>;
}
