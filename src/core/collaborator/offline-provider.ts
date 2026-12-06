/**
 * PURE offline Collaborator provider (§9). This is the ONLY provider shipped in the offline scaffold: it is never
 * configured and `poll()` always resolves to an empty list. It performs NO network, DNS or socket I/O — a real
 * out-of-band interaction server is external infrastructure that cannot run offline inside the extension.
 *
 * SEAM FOR A FUTURE ONLINE BUILD: an HTTP-backed provider would implement the same `CollaboratorProvider` interface
 * — holding a `serverUrl`/`baseDomain`, setting `isConfigured = true`, and in `poll()` performing an authenticated
 * fetch to the interaction server and mapping the JSON response to `OobInteraction[]`. That network code is
 * deliberately NOT implemented here; see `background/collaborator/service.ts` for where it would be plugged in.
 */
import type { CollaboratorProvider, OobInteraction } from './types';

export class OfflineCollaboratorProvider implements CollaboratorProvider {
  /** Always false: no external interaction server is wired up in the offline scaffold. */
  readonly isConfigured = false;

  /** Tokens that have been handed out. Kept only so a future provider swap can inherit them; never polled offline. */
  private readonly registered = new Set<string>();

  register(token: string): void {
    this.registered.add(token.toLowerCase());
  }

  /** No external server to query offline: resolve to an empty list without any I/O. */
  async poll(): Promise<OobInteraction[]> {
    return [];
  }

  /** Count of tokens registered this session (diagnostics / tests only). */
  get registeredCount(): number {
    return this.registered.size;
  }
}
