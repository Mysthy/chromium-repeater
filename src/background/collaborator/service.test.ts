import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollaboratorConfig, CollaboratorProvider, OobInteraction } from '../../core/collaborator/types';
import type { PortMessage } from '../../shared/messages';
import { CollaboratorService } from './service';

const broadcast = vi.fn<(m: PortMessage) => void>();

function make(collaborator: CollaboratorConfig = { serverUrl: '', baseDomain: '' }, provider?: CollaboratorProvider) {
  let n = 0;
  let r = 0;
  return new CollaboratorService({
    getSettings: () => ({ collaborator }),
    broadcast,
    // Deterministic but varying, so successive tokens differ (a constant rng would mint identical tokens).
    rng: () => (r = (r + 0.137) % 1),
    now: () => 1000 + n++,
    ...(provider ? { provider } : {}),
  });
}

beforeEach(() => vi.resetAllMocks());

describe('CollaboratorService (offline scaffold)', () => {
  it('reports not configured and empty interactions by default', async () => {
    const svc = make();
    const state = svc.state();
    expect(state.configured).toBe(false);
    expect(state.interactions).toEqual([]);
    expect(state.payloads).toEqual([]);
    expect(await svc.poll()).toEqual([]);
  });

  it('falls back to the placeholder base domain when none is configured', () => {
    const svc = make();
    const payload = svc.generate();
    expect(payload.host.endsWith('.oob.invalid')).toBe(true);
    expect(svc.state().baseDomain).toBe('oob.invalid');
    expect(broadcast).toHaveBeenCalledWith({ type: 'collaborator-changed' });
  });

  it('mints payloads under the configured base domain and lists them newest-first', () => {
    const svc = make({ serverUrl: 'https://oob.example.com', baseDomain: 'oob.example.com' });
    const first = svc.generate('Repeater 1');
    const second = svc.generate('Repeater 2');
    expect(first.host.endsWith('.oob.example.com')).toBe(true);
    const state = svc.state();
    expect(state.serverUrl).toBe('https://oob.example.com');
    expect(state.payloads.map(p => p.context)).toEqual(['Repeater 2', 'Repeater 1']);
    expect([first.token, second.token].every(Boolean)).toBe(true);
  });

  it('with an injected online provider, correlates and retains polled interactions', async () => {
    const interactions: OobInteraction[] = [];
    const provider: CollaboratorProvider = {
      isConfigured: true,
      register: vi.fn(),
      poll: async () => interactions.splice(0),
    };
    const svc = make({ serverUrl: 'https://s', baseDomain: 'oob.test' }, provider);
    const payload = svc.generate('ctx');
    interactions.push({ id: 'i1', token: payload.token, host: payload.host, kind: 'dns', at: 5 });
    const fresh = await svc.poll();
    expect(fresh).toHaveLength(1);
    expect(svc.state().configured).toBe(true);
    expect(svc.state().interactions).toHaveLength(1);
    // Polling again with no new interactions does not duplicate.
    await svc.poll();
    expect(svc.state().interactions).toHaveLength(1);
  });

  it('never throws when a provider poll rejects', async () => {
    const provider: CollaboratorProvider = {
      isConfigured: true,
      register: vi.fn(),
      poll: async () => { throw new Error('network down'); },
    };
    const svc = make({ serverUrl: 'https://s', baseDomain: 'oob.test' }, provider);
    expect(await svc.poll()).toEqual([]);
  });
});
