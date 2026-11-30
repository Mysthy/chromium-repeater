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
    optional_host_permissions: ['<all_urls>'],
  },
});
