import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { LanguageSetting } from '../../shared/settings';
import { COLLABORATOR_EN, COLLABORATOR_RU } from './collaborator';
import { COMMON_EN, COMMON_RU } from './common';
import { COMPARER_EN, COMPARER_RU } from './comparer';
import { DECODER_EN, DECODER_RU } from './decoder';
import { HISTORY_EN } from './history.en';
import { HISTORY_RU } from './history.ru';
import { INTERCEPT_EN } from './intercept.en';
import { INTERCEPT_RU } from './intercept.ru';
import { INTRUDER_EN } from './intruder.en';
import { INTRUDER_RU } from './intruder.ru';
import { JWT_EN, JWT_RU } from './jwt';
import { interpolate, resolveLocale, type Locale } from './locale';
import { REPEATER_EN } from './repeater.en';
import { REPEATER_RU } from './repeater.ru';
import { SETTINGS_EN, SETTINGS_RU } from './settings';
import { SCANNER_EN, SCANNER_RU } from './scanner';
import { SEQUENCER_EN, SEQUENCER_RU } from './sequencer';
import { TARGET_EN, TARGET_RU } from './target';
import { WSREPEATER_EN, WSREPEATER_RU } from './wsrepeater';
import { RAWTRANSPORT_EN, RAWTRANSPORT_RU } from './rawtransport';

export type { Locale } from './locale';

export const MESSAGES = {
  en: {
    ...COMMON_EN,
    ...SETTINGS_EN,
    ...HISTORY_EN,
    ...REPEATER_EN,
    ...INTRUDER_EN,
    ...INTERCEPT_EN,
    ...JWT_EN,
    ...DECODER_EN,
    ...COMPARER_EN,
    ...TARGET_EN,
    ...SCANNER_EN,
    ...SEQUENCER_EN,
    ...WSREPEATER_EN,
    ...COLLABORATOR_EN,
    ...RAWTRANSPORT_EN,
  },
  ru: {
    ...COMMON_RU,
    ...SETTINGS_RU,
    ...HISTORY_RU,
    ...REPEATER_RU,
    ...INTRUDER_RU,
    ...INTERCEPT_RU,
    ...JWT_RU,
    ...DECODER_RU,
    ...COMPARER_RU,
    ...TARGET_RU,
    ...SCANNER_RU,
    ...SEQUENCER_RU,
    ...WSREPEATER_RU,
    ...COLLABORATOR_RU,
    ...RAWTRANSPORT_RU,
  },
} as const satisfies Record<Locale, Record<string, string>>;

export type MessageKey = keyof typeof MESSAGES.en;

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  return interpolate(MESSAGES[locale][key], params);
}

export interface I18nContextValue {
  locale: Locale;
  language: LanguageSetting;
  setLanguage: (next: LanguageSetting) => void;
  t: (key: MessageKey, params?: Readonly<Record<string, string | number>>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'en',
  language: 'auto',
  setLanguage: () => {},
  t: (key, params) => translate('en', key, params),
});

export interface I18nProviderProps {
  language: LanguageSetting;
  onChangeLanguage: (next: LanguageSetting) => void;
  children: ReactNode;
}

export function I18nProvider({ language, onChangeLanguage, children }: I18nProviderProps) {
  const locale = resolveLocale(language);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const t = useCallback(
    (key: MessageKey, params?: Readonly<Record<string, string | number>>) => translate(locale, key, params),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, language, setLanguage: onChangeLanguage, t }),
    [locale, language, onChangeLanguage, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function LanguageToggle() {
  const { locale, language, setLanguage, t } = useI18n();
  const modeLabel = language === 'auto'
    ? t('lang.mode.auto', { resolved: locale.toUpperCase() })
    : t(`lang.mode.${language}`);

  return (
    <div
      className="lang-toggle"
      role="group"
      aria-label={t('lang.toggleAria')}
      title={t('lang.toggleTooltip', { mode: modeLabel })}
    >
      {(['en', 'ru'] as const).map(code => (
        <button
          key={code}
          type="button"
          className={`lang-toggle-btn ${locale === code ? 'is-active' : ''}`}
          aria-pressed={locale === code}
          onClick={() => setLanguage(code)}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
