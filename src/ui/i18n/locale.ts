import type { LanguageSetting } from '../../shared/settings';

export type Locale = 'en' | 'ru';

export function detectBrowserLanguage(): string {
  if (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage) {
    const uiLang = chrome.i18n.getUILanguage();
    if (uiLang) return uiLang;
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language;
  }
  return 'en';
}

export function resolveLocale(setting: LanguageSetting, browserLang?: string): Locale {
  if (setting === 'en' || setting === 'ru') return setting;
  const tag = (browserLang ?? detectBrowserLanguage()).trim().toLowerCase();
  return tag.startsWith('ru') ? 'ru' : 'en';
}

export function interpolate(
  template: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  );
}
