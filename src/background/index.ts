/**
 * Service worker wiring (M2): capture + storage.
 *
 * MV3 rule: every chrome listener is registered synchronously while this function runs (top level of
 * the worker start). Handlers await `init` (settings load + capture recovery + boot hooks) before acting.
 */
import { HISTORY_PORT, isRuntimeRequest, type PortMessage, type RequestMap, type RuntimeRequest } from '../shared/messages';
import { SETTINGS_STORAGE_KEY } from '../shared/settings';
import { CaptureManager } from './capture/capture-manager';
import { registerWebRequestListeners } from './capture/webrequest-source';
import { onBootHooks, runBootHooks } from './recovery';
import { SettingsStore } from './settings-store';
import { StorageWriter } from './storage/writer';

export { onBootHooks } from './recovery';
export type { BootContext, BootHook } from './recovery';

type Response<K extends keyof RequestMap> = RequestMap[K]['response'];
export type RequestHandler<K extends keyof RequestMap> =
  (request: Extract<RuntimeRequest, { type: K }>, sender: chrome.runtime.MessageSender) => Promise<Response<K>>;
export type RequestHandlers = { [K in keyof RequestMap]: RequestHandler<K> };

export interface BackgroundContext {
  settings: SettingsStore;
  writer: StorageWriter;
  manager: CaptureManager;
  /** Resolves (never rejects) when settings are loaded, capture state recovered and boot hooks ran. */
  init: Promise<void>;
  /** Runtime message handlers. M4 replaces 'repeater/send'. */
  handlers: RequestHandlers;
  broadcast: (message: PortMessage) => void;
  /** Boot hooks (DNR sweep, Repeater run recovery...). Same array as the exported `onBootHooks`. */
  bootHooks: typeof onBootHooks;
}

export const REPEATER_UNAVAILABLE = 'Repeater transport not available yet';

/** Only our own extension pages (popup, devtools, options, side panel) may talk to the worker. */
function isOwnSender(sender: { id?: string; origin?: string } | undefined): boolean {
  return !!sender && sender.id === chrome.runtime.id && sender.origin === `chrome-extension://${chrome.runtime.id}`;
}

let context: BackgroundContext | undefined;
export function getBackground(): BackgroundContext | undefined {
  return context;
}

export function startBackground(): BackgroundContext {
  const settings = new SettingsStore();
  const ports = new Set<chrome.runtime.Port>();
  const broadcast = (message: PortMessage) => {
    for (const port of [...ports]) {
      try { port.postMessage(message); } catch { ports.delete(port); }
    }
  };
  const writer = new StorageWriter({ getSettings: () => settings.get(), broadcast });
  // `init` is assigned below, after the listeners are registered; the closures only read it later.
  let init: Promise<void> = Promise.resolve();
  const manager = new CaptureManager({ writer, getSettings: () => settings.get(), broadcast, ready: () => init });
  settings.onChange(next => manager.settingsChanged(next));

  const handlers: RequestHandlers = {
    async 'capture/start'(request) {
      return manager.start(request.tabId, request.mode ?? 'cdp');
    },
    async 'capture/stop'(request) {
      await manager.stop(request.tabId);
      return { ok: true };
    },
    async 'capture/state'() {
      return { ok: true, tabs: manager.states() };
    },
    async 'history/clear'() {
      await manager.clearHistory();
      return { ok: true };
    },
    async 'settings/changed'() {
      await settings.load();
      return { ok: true };
    },
    // M4 replaces this handler.
    async 'repeater/send'() {
      return { ok: false, error: REPEATER_UNAVAILABLE };
    },
  };

  // ---- listeners: all registered synchronously ---------------------------

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (!isOwnSender(sender) || !isRuntimeRequest(message)) return false;
    void (async () => {
      await init;
      try {
        const handler = handlers[message.type] as (r: RuntimeRequest, s: chrome.runtime.MessageSender) => Promise<unknown>;
        sendResponse(await handler(message, sender));
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
    return true;
  });

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== HISTORY_PORT || !isOwnSender(port.sender)) return;
    ports.add(port);
    port.onDisconnect.addListener(() => { ports.delete(port); });
    void init.then(() => {
      try { port.postMessage({ type: 'capture-state', tabs: manager.states() } satisfies PortMessage); } catch { ports.delete(port); }
    });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SETTINGS_STORAGE_KEY in changes) settings.apply(changes[SETTINGS_STORAGE_KEY].newValue);
  });

  chrome.debugger.onEvent.addListener((source, method, params) => {
    void init.then(() => manager.cdp.handleEvent(source, method, params));
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    void init.then(() => manager.cdp.handleDetach(source, reason));
  });
  registerWebRequestListeners(manager.webRequest);
  chrome.webNavigation.onCreatedNavigationTarget.addListener(details => {
    void init.then(() => manager.onPopup(details.sourceTabId, details.tabId));
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    void init.then(() => manager.onTabRemoved(tabId));
  });
  chrome.permissions.onRemoved.addListener(removed => {
    void init.then(() => manager.onPermissionsRemoved(removed));
  });

  // ---- boot ---------------------------------------------------------------

  init = (async () => {
    try {
      manager.settingsChanged(await settings.load());
      await manager.recover();
      await writer.sweepRetention(true);
    } catch (error) {
      console.error('background boot failed', error);
    }
    await runBootHooks({ now: Date.now() });
  })();

  context = { settings, writer, manager, init, handlers, broadcast, bootHooks: onBootHooks };
  return context;
}
