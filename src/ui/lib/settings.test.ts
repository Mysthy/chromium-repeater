import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'vitest';
import { EMPTY_SCOPE } from '../../core/scope';
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY, type Settings } from '../../shared/settings';
import { addHostToScope } from '../popup/scope-helper';
import { loadSettings, saveSettings, updateSettings } from './settings';

function createFakeChromeStorage(initial?: Partial<Settings>) {
  const store = new Map<string, unknown>();
  if (initial !== undefined) {
    store.set(SETTINGS_STORAGE_KEY, initial);
  }
  let notifyCount = 0;
  let failGet = false;

  const chromeMock = {
    storage: {
      local: {
        async get(key?: string | string[] | Record<string, unknown> | null) {
          if (failGet) {
            throw new Error('storage read failed');
          }
          if (typeof key === 'string') {
            return store.has(key) ? { [key]: store.get(key) } : {};
          }
          const out: Record<string, unknown> = {};
          for (const [k, v] of store.entries()) out[k] = v;
          return out;
        },
        async set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) {
            store.set(k, v);
          }
        },
      },
    },
    runtime: {
      async sendMessage(msg: { type?: string }) {
        if (msg?.type === 'settings/changed') {
          notifyCount += 1;
        }
        return { ok: true };
      },
    },
  } as unknown as typeof chrome;

  return {
    chromeMock,
    store,
    getNotifyCount: () => notifyCount,
    setFailGet: (v: boolean) => { failGet = v; },
  };
}

const g = globalThis as unknown as { chrome?: typeof chrome };
const originalChrome = g.chrome;

afterEach(() => {
  if (originalChrome === undefined) {
    delete g.chrome;
  } else {
    g.chrome = originalChrome;
  }
});

describe('settings save merge', () => {
  test('saveSettings reads fresh settings from storage and merges partial updates without clobbering user settings with defaults', async () => {
    const env = createFakeChromeStorage({
      maxExchanges: 12_345,
      redactExportsByDefault: false,
      maxBodyBytes: 2 * 1024 * 1024,
      scope: {
        include: [{ enabled: true, protocol: 'https', host: 'existing.example.test' }],
        exclude: [{ enabled: true, protocol: 'any', host: 'noise.example.test' }],
      },
    });
    g.chrome = env.chromeMock;

    // Save only a partial scope update (as Popup "Save scope" does) — other user settings must remain intact.
    const { settings: saved } = await saveSettings({
      scope: {
        include: [{ enabled: true, protocol: 'any', host: 'new.example.test' }],
        exclude: [],
      },
    });

    assert.equal(saved.maxExchanges, 12_345);
    assert.equal(saved.redactExportsByDefault, false);
    assert.equal(saved.maxBodyBytes, 2 * 1024 * 1024);
    assert.deepEqual(saved.scope.include, [{ enabled: true, protocol: 'any', host: 'new.example.test' }]);
    assert.equal(env.getNotifyCount(), 1);

    // Subsequent partial save of maxExchanges (as SettingsView editing one field does) preserves the latest stored scope.
    const { settings: saved2 } = await saveSettings({ maxExchanges: 25_000 });
    assert.equal(saved2.maxExchanges, 25_000);
    assert.equal(saved2.redactExportsByDefault, false);
    assert.deepEqual(saved2.scope.include, [{ enabled: true, protocol: 'any', host: 'new.example.test' }]);
    assert.equal(env.getNotifyCount(), 2);
  });

  test('updateSettings merges popup Add host against fresh storage and never mutates frozen defaults', async () => {
    const env = createFakeChromeStorage({
      maxExchanges: 9_999,
      bodiesOnlyInScope: false,
      scope: {
        include: [{ enabled: true, protocol: 'any', host: 'first.example.test' }],
        exclude: [],
      },
    });
    g.chrome = env.chromeMock;

    // Simulate popup adding a second host before local React state had loaded storage.
    const res = await updateSettings(current => {
      const added = addHostToScope(current.scope, 'https://second.example.test/api');
      return added.added ? { scope: added.scope } : null;
    });

    assert.equal(res.changed, true);
    assert.equal(res.settings.maxExchanges, 9_999);
    assert.equal(res.settings.bodiesOnlyInScope, false);
    assert.deepEqual(
      res.settings.scope.include.map(r => r.host),
      ['first.example.test', 'second.example.test'],
    );

    // Re-adding the same host returns changed=false and does not write or notify again.
    const dup = await updateSettings(current => {
      const added = addHostToScope(current.scope, 'https://second.example.test/other');
      return added.added ? { scope: added.scope } : null;
    });
    assert.equal(dup.changed, false);
    assert.equal(env.getNotifyCount(), 1);

    // Deep-frozen defaults remain intact.
    assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
    assert.ok(Object.isFrozen(EMPTY_SCOPE));
    assert.deepEqual(EMPTY_SCOPE.include, []);
  });

  test('refuses to overwrite storage with DEFAULT_SETTINGS if reading storage fails at save time', async () => {
    const original = {
      maxExchanges: 7_777,
      redactExportsByDefault: false,
    };
    const env = createFakeChromeStorage(original);
    g.chrome = env.chromeMock;

    env.setFailGet(true);
    await assert.rejects(() => saveSettings({ maxExchanges: 5_000 }), /storage read failed/);

    // Stored value was NOT overwritten with DEFAULT_SETTINGS.
    env.setFailGet(false);
    const loaded = await loadSettings();
    assert.equal(loaded.maxExchanges, 7_777);
    assert.equal(loaded.redactExportsByDefault, false);
    assert.equal(env.getNotifyCount(), 0);
  });
});
