/** Serializable Collaborator / OOB types shared between the service worker and the UI (JSON-safe, no bytes). */

import type { OobInteraction } from '../core/collaborator/types';

export type { OobInteraction, OobKind } from '../core/collaborator/types';

/** One generated payload as surfaced to the UI (what the user pastes into a request). */
export interface CollaboratorPayloadView {
  token: string;
  host: string;
  createdAt: number;
  context?: string;
}

/** Full Collaborator snapshot the UI renders. `configured` is false in the offline scaffold. */
export interface CollaboratorState {
  /** True only when an external interaction server is wired up. Always false in the offline scaffold. */
  configured: boolean;
  /** Effective base domain payload hosts are minted under (may be the non-routable placeholder). */
  baseDomain: string;
  /** Configured external server URL, redacted of any query/fragment; empty when unset. */
  serverUrl: string;
  /** Payloads generated this session, newest first. */
  payloads: CollaboratorPayloadView[];
  /** Interactions reported so far. Always empty offline. */
  interactions: OobInteraction[];
}
