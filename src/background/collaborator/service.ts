/**
 * Collaborator / OOB service (§9) — OFFLINE SCAFFOLD.
 *
 * A real Burp-Collaborator-style feature depends on an EXTERNAL out-of-band interaction server (a public
 * DNS/HTTP/SMTP listener that records contacts to unique payload hosts). That server cannot run offline inside a
 * browser extension, so this service ships with the pure `OfflineCollaboratorProvider`: it is never configured and
 * its `poll()` returns nothing. The service NEVER throws when unconfigured — `poll()` is a no-op and `generate()`
 * still mints client-side payload tokens the user can paste into requests.
 *
 * SEAM: to make this live, construct the service with a real `CollaboratorProvider` (an HTTP-backed one reading
 * `settings.collaborator.serverUrl`) via the `provider` dependency; nothing else in the message wiring changes.
 */
import { CorrelationMap, generatePayload, normalizeBaseDomain, PLACEHOLDER_BASE_DOMAIN } from '../../core/collaborator/tokens';
import type { CollaboratorProvider, OobInteraction } from '../../core/collaborator/types';
import { OfflineCollaboratorProvider } from '../../core/collaborator/offline-provider';
import type { CollaboratorPayloadView, CollaboratorState } from '../../shared/collaborator';
import type { PortMessage } from '../../shared/messages';
import type { Settings } from '../../shared/settings';

/** Most payloads retained in the live session view (older ones are dropped). */
export const MAX_COLLABORATOR_PAYLOADS = 200;
/** Most interactions retained in the live session view. */
export const MAX_COLLABORATOR_INTERACTIONS = 500;

export interface CollaboratorDeps {
  getSettings: () => Pick<Settings, 'collaborator'>;
  broadcast: (message: PortMessage) => void;
  /** Defaults to the offline provider; an online build injects a network-backed one. */
  provider?: CollaboratorProvider;
  /** Random source; defaults to Math.random. Payload tokens are not security tokens. */
  rng?: () => number;
  now?: () => number;
}

/** A [0, 1) float from the CSPRNG: OOB payload ids must not be predictable once a real provider is wired in. */
function cryptoRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 0x1_0000_0000;
}

export class CollaboratorService {
  private readonly deps: CollaboratorDeps;
  private readonly provider: CollaboratorProvider;
  private readonly rng: () => number;
  private readonly now: () => number;
  private readonly correlation = new CorrelationMap();
  private readonly interactions: OobInteraction[] = [];

  constructor(deps: CollaboratorDeps) {
    this.deps = deps;
    this.provider = deps.provider ?? new OfflineCollaboratorProvider();
    this.rng = deps.rng ?? cryptoRandom;
    this.now = deps.now ?? Date.now;
  }

  /** Mint a client-side payload under the configured base domain (or the placeholder when unset). Never throws. */
  generate(context?: string): CollaboratorPayloadView {
    const baseDomain = this.deps.getSettings().collaborator?.baseDomain || '';
    const payload = generatePayload({
      rng: this.rng,
      baseDomain,
      now: this.now(),
      ...(context !== undefined ? { context } : {}),
    });
    this.correlation.register(payload);
    this.provider.register(payload.token);
    this.trimPayloads();
    this.changed();
    return this.toView(payload);
  }

  /**
   * Poll the provider for new interactions. Offline this is a no-op returning []. When a real provider is wired up,
   * new interactions are correlated back to their payload context and retained for the UI.
   */
  async poll(): Promise<OobInteraction[]> {
    let fresh: OobInteraction[] = [];
    try {
      fresh = await this.provider.poll();
    } catch {
      // A future network provider must not break the UI poll loop; treat failures as "nothing new".
      fresh = [];
    }
    if (fresh.length) {
      const seen = new Set(this.interactions.map(i => i.id));
      for (const interaction of fresh) {
        if (!seen.has(interaction.id)) this.interactions.push(interaction);
      }
      if (this.interactions.length > MAX_COLLABORATOR_INTERACTIONS) {
        this.interactions.splice(0, this.interactions.length - MAX_COLLABORATOR_INTERACTIONS);
      }
      this.changed();
    }
    return fresh;
  }

  /** JSON-safe snapshot for the UI. */
  state(): CollaboratorState {
    const cfg = this.deps.getSettings().collaborator ?? {};
    const baseDomain = normalizeBaseDomain(cfg.baseDomain) || PLACEHOLDER_BASE_DOMAIN;
    return {
      configured: this.provider.isConfigured,
      baseDomain,
      serverUrl: cfg.serverUrl ?? '',
      payloads: this.correlation.payloads().map(p => this.toView(p)),
      interactions: this.interactions.slice(),
    };
  }

  private toView(payload: { token: string; host: string; createdAt: number; context?: string }): CollaboratorPayloadView {
    return {
      token: payload.token,
      host: payload.host,
      createdAt: payload.createdAt,
      ...(payload.context !== undefined ? { context: payload.context } : {}),
    };
  }

  private trimPayloads(): void {
    const all = this.correlation.payloads();
    if (all.length <= MAX_COLLABORATOR_PAYLOADS) return;
    // CorrelationMap has no bulk prune; rebuild by re-registering only the newest payloads.
    const keep = all.slice(0, MAX_COLLABORATOR_PAYLOADS);
    this.correlation.clear();
    for (const p of keep) this.correlation.register(p);
  }

  private changed(): void {
    this.deps.broadcast({ type: 'collaborator-changed' });
  }
}
