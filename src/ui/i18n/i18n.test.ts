import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import { MESSAGES, type MessageKey, translate } from './index';
import { interpolate, resolveLocale } from './locale';
import { translateLintIssue } from './repeaterHelpers';

describe('resolveLocale', () => {
  it('detects Russian for auto mode on ru* browser tags and falls back to English', () => {
    expect(resolveLocale('auto', 'ru')).toBe('ru');
    expect(resolveLocale('auto', 'ru-RU')).toBe('ru');
    expect(resolveLocale('auto', 'RU-KZ')).toBe('ru');
    expect(resolveLocale('auto', 'en-US')).toBe('en');
    expect(resolveLocale('auto', 'de-DE')).toBe('en');
    expect(resolveLocale('auto', '')).toBe('en');
  });

  it('respects explicit en/ru settings regardless of browser language', () => {
    expect(resolveLocale('en', 'ru-RU')).toBe('en');
    expect(resolveLocale('ru', 'en-US')).toBe('ru');
  });
});

describe('interpolate and translate', () => {
  it('substitutes placeholders and leaves unknown placeholders untouched', () => {
    expect(interpolate('Hello {name}, {count} items ({other})', { name: 'A', count: 3 }))
      .toBe('Hello A, 3 items ({other})');
    expect(translate('ru', 'app.nav.history')).toBe('История');
    expect(translate('en', 'app.nav.history')).toBe('History');
  });
});

describe('translation catalog parity', () => {
  it('has identical keys, non-empty values, and matching placeholders in EN and RU', () => {
    const enKeys = (Object.keys(MESSAGES.en) as MessageKey[]).sort();
    const ruKeys = (Object.keys(MESSAGES.ru) as MessageKey[]).sort();
    expect(ruKeys).toEqual(enKeys);

    const placeholderRe = /\{[a-zA-Z0-9_]+\}/g;
    for (const key of enKeys) {
      const enVal = MESSAGES.en[key];
      const ruVal = MESSAGES.ru[key];
      assert.ok(enVal.trim().length > 0, `Empty EN translation for ${key}`);
      assert.ok(ruVal.trim().length > 0, `Empty RU translation for ${key}`);
      const enVars = [...(enVal.match(placeholderRe) ?? [])].sort();
      const ruVars = [...(ruVal.match(placeholderRe) ?? [])].sort();
      expect(ruVars, `Placeholder mismatch for ${key}`).toEqual(enVars);
    }
  });
});

describe('translateLintIssue', () => {
  it('localizes known LintCode messages in Russian and preserves English', () => {
    const issue = { code: 'BODY_ON_GET_HEAD', severity: 'error' as const, message: 'The browser cannot send a body with GET or HEAD.' };
    expect(translateLintIssue(issue, 'en')).toBe(issue.message);
    expect(translateLintIssue(issue, 'ru')).toContain('GET или HEAD');

    const headerIssue = {
      code: 'UNOVERRIDABLE_HEADER',
      severity: 'error' as const,
      message: 'The browser transport cannot override Connection.',
      header: 'Connection',
    };
    expect(translateLintIssue(headerIssue, 'ru')).toContain('Connection');
  });
});
