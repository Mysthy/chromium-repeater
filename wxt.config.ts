import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  manifestVersion: 3,
  manifest: {
    name: 'Chromium Repeater',
    minimum_chrome_version: '125',
    permissions: [
      'debugger', 'webRequest', 'declarativeNetRequest', 'storage',
      'unlimitedStorage', 'webNavigation', 'tabs',
    ],
    // §12 execution server: let the background service worker fetch the loopback companion server. A match pattern
    // carries no port, so this grants any port on 127.0.0.1 (the server binds loopback only). The default MV3 CSP
    // restricts script/object sources, not connect/fetch, so no CSP change is needed for these requests.
    host_permissions: ['http://127.0.0.1/*'],
    optional_host_permissions: ['<all_urls>'],
  },
});
