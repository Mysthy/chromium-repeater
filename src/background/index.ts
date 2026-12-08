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
import { deleteIntruderAttack } from '../shared/db';
import { InterceptService } from './intercept/service';
import { IntruderService } from './intruder/service';
import { RepeaterCorrelator } from './repeater/correlate';
import { registerRepeaterListeners } from './repeater/listeners';
import { RepeaterService } from './repeater/service';
import { recoverPendingRuns } from './repeater/store';
import { ActiveScanService } from './scanner/active-service';
import { ExecServerService } from './execserver/service';
import { SettingsStore } from './settings-store';
import { StorageWriter } from './storage/writer';
import { WsRepeaterService } from './wsrepeater/service';
import { CollaboratorService } from './collaborator/service';
import { RawTransportBridge } from './rawtransport/bridge';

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
  intruder: IntruderService;
  activeScanner: ActiveScanService;
  execserver: ExecServerService;
  intercept: InterceptService;
  wsrepeater: WsRepeaterService;
  collaborator: CollaboratorService;
  /** §11 raw-transport bridge to a native host (offline scaffold; degrades cleanly when no host is installed). */
  rawtransport: RawTransportBridge;
  /** Resolves (never rejects) when settings are loaded, capture state recovered and boot hooks ran. */
  init: Promise<void>;
  /** Runtime message handlers. */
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

const recoverRepeater = ({ now }: { now: number }) =>
  recoverPendingRuns(now, message => context?.broadcast(message));
const recoverIntruder = ({ now }: { now: number }) =>
  context?.intruder ? context.intruder.recover(now) : Promise.resolve();
const recoverExecServer = () =>
  context?.execserver ? context.execserver.recover() : Promise.resolve();

export function startBackground(): BackgroundContext {
  const bootTime = Date.now();
  // The DNR sweep is not a boot hook: it starts right after the listeners are registered and gates only repeater dispatch.
  if (!onBootHooks.includes(recoverRepeater)) onBootHooks.push(recoverRepeater);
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
  // `intercept` is constructed just below but needs `manager.cdp`; the forwarder reads it lazily.
  let intercept: InterceptService | undefined;
  const manager = new CaptureManager({
    writer, getSettings: () => settings.get(), broadcast, ready: () => init,
    onFetchEvent: (tabId, sessionId, method, params) => intercept?.onFetchEvent(tabId, sessionId, method, params),
  });
  settings.onChange(next => manager.settingsChanged(next));
  intercept = new InterceptService({
    cdp: manager.cdp,
    send: (target, method, params) => chrome.debugger.sendCommand(target as chrome.debugger.DebuggerSession, method, params),
    broadcast,
    getSettings: () => settings.get(),
  });

  const repeaterCorrelator = new RepeaterCorrelator(chrome.runtime.id);
  const repeater = new RepeaterService({ correlator: repeaterCorrelator, getSettings: () => settings.get(), broadcast });
  const intruder = new IntruderService({ repeater, getSettings: () => settings.get(), broadcast });
  const activeScanner = new ActiveScanService({ repeater, getSettings: () => settings.get(), broadcast });
  const execserver = new ExecServerService({ getSettings: () => settings.get(), broadcast });
  const wsrepeater = new WsRepeaterService({ getSettings: () => settings.get(), broadcast });
  // Offline Collaborator scaffold: ships the never-configured offline provider (no external interaction server).
  const collaborator = new CollaboratorService({ getSettings: () => settings.get(), broadcast });
  const rawtransport = new RawTransportBridge({ getSettings: () => settings.get() });
  if (!onBootHooks.includes(recoverIntruder)) onBootHooks.push(recoverIntruder);
  if (!onBootHooks.includes(recoverExecServer)) onBootHooks.push(recoverExecServer);

  const handlers: RequestHandlers = {
    async 'capture/start'(request) {
      return manager.start(request.tabId, request.mode ?? 'cdp', { webSocketMode: request.webSocketMode });
    },
    async 'capture/stop'(request) {
      // An extension-initiated detach fires no onDetach: release the tab's paused requests and forget its intercept
      // state here, or re-enabling intercept later finds a stale "enabled" tab.
      try { await intercept?.disable(request.tabId); } catch { /* best effort */ }
      intercept?.closeTab(request.tabId);
      await manager.stop(request.tabId);
      return { ok: true };
    },
    async 'capture/state'() {
      return { ok: true, tabs: manager.states() };
    },
    async 'history/clear'() {
      await manager.clearHistory();
      wsrepeater.clearClosed();
      return { ok: true };
    },
    async 'settings/changed'() {
      await settings.load();
      return { ok: true };
    },
    async 'repeater/send'(request) {
      if (!chrome.declarativeNetRequest) return { ok: false, error: REPEATER_UNAVAILABLE };
      return { ok: true, runId: await repeater.send(request) };
    },
    async 'intruder/start'(request) {
      if (!chrome.declarativeNetRequest) return { ok: false, error: REPEATER_UNAVAILABLE };
      try {
        return { ok: true, attackId: await intruder.start(request.attack) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'intruder/pause'(request) {
      intruder.pause(request.attackId);
      return { ok: true };
    },
    async 'intruder/resume'(request) {
      intruder.resume(request.attackId);
      return { ok: true };
    },
    async 'intruder/stop'(request) {
      intruder.stop(request.attackId);
      return { ok: true };
    },
    async 'intruder/delete'(request) {
      intruder.stop(request.attackId);
      await intruder.waitFor(request.attackId);
      await deleteIntruderAttack(request.attackId);
      return { ok: true };
    },
    async 'scanner/active-start'(request) {
      if (!chrome.declarativeNetRequest) return { ok: false, error: REPEATER_UNAVAILABLE };
      try {
        return { ok: true, scanId: activeScanner.start(request.scan) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'scanner/active-stop'(request) {
      activeScanner.stop(request.scanId);
      return { ok: true };
    },
    async 'execserver/health'(request) {
      try {
        const override: { url?: string; token?: string } = {};
        if (request.url !== undefined) override.url = request.url;
        if (request.token !== undefined) override.token = request.token;
        return { ok: true, health: await execserver.health(override) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'execserver/run'(request) {
      try {
        return { ok: true, jobId: await execserver.run(request.request) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'execserver/cancel'(request) {
      await execserver.cancel(request.jobId);
      return { ok: true };
    },
    async 'intercept/enable'(request) {
      try {
        await intercept!.enable(request.tabId);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'intercept/disable'(request) {
      await intercept!.disable(request.tabId);
      return { ok: true };
    },
    async 'intercept/state'() {
      return { ok: true, ...intercept!.state() };
    },
    async 'intercept/forward'(request) {
      try {
        await intercept!.forward(request.tabId, request.id, request.raw);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'intercept/drop'(request) {
      await intercept!.drop(request.tabId, request.id);
      return { ok: true };
    },
    async 'intercept/forward-all'(request) {
      await intercept!.forwardAll(request.tabId);
      return { ok: true };
    },
    async 'intercept/response-body'(request) {
      return { ok: true, raw: await intercept!.responseBody(request.tabId, request.id) };
    },
    async 'wsrepeater/open'(request) {
      try {
        return { ok: true, ...(await wsrepeater.open(request.url)) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'wsrepeater/send'(request) {
      try {
        wsrepeater.send(request.sessionId, request.kind, request.data);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async 'wsrepeater/close'(request) {
      wsrepeater.close(request.sessionId);
      return { ok: true };
    },
    async 'wsrepeater/state'() {
      return { ok: true, sessions: wsrepeater.snapshot() };
    },
    async 'collaborator/generate'(request) {
      return { ok: true, payload: collaborator.generate(request.context) };
    },
    async 'collaborator/poll'() {
      return { ok: true, interactions: await collaborator.poll() };
    },
    async 'collaborator/state'() {
      return { ok: true, state: collaborator.state() };
    },
    async 'rawtransport/capability'() {
      return { ok: true, capability: await rawtransport.capability() };
    },
    async 'rawtransport/send'(request) {
      return { ok: true, result: await rawtransport.send(request) };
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
    void init.then(() => {
      manager.cdp.handleDetach(source, reason);
      if (source.tabId !== undefined) intercept?.closeTab(source.tabId);
    });
  });
  registerWebRequestListeners(manager.webRequest);
  registerRepeaterListeners(repeaterCorrelator);
  chrome.webNavigation.onCreatedNavigationTarget.addListener(details => {
    void init.then(() => manager.onPopup(details.sourceTabId, details.tabId));
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    void init.then(() => { void manager.onTabRemoved(tabId); intercept?.closeTab(tabId); });
  });
  chrome.permissions.onRemoved.addListener(removed => {
    void init.then(() => manager.onPermissionsRemoved(removed));
  });

  // ---- boot ---------------------------------------------------------------

  // Remove every session rule a previous worker left behind. Fire and forget: `init` (and with it every capture
  // handler) never waits for this sweep. It never rejects and every wait for it is bounded (SWEEP_TIMEOUT_MS); the
  // Repeater gates its own dispatch on it, retries it before each send and refuses to send while it fails or hangs.
  void repeater.sweepAtBoot();

  init = (async () => {
    try {
      manager.settingsChanged(await settings.load());
      await writer.interruptOpenSockets(bootTime);
      await manager.recover();
      await writer.sweepRetention(true);
    } catch (error) {
      console.error('background boot failed', error);
    }
    await runBootHooks({ now: bootTime });
  })();

  context = { settings, writer, manager, intruder, activeScanner, execserver, intercept: intercept!, wsrepeater, collaborator, rawtransport, init, handlers, broadcast, bootHooks: onBootHooks };
  return context;
}
