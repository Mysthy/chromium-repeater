import assert from 'node:assert/strict';
import { test } from 'vitest';
import { applyTheme, getInitialTheme, loadTheme, normalizeTheme, saveTheme, THEME_STORAGE_KEY } from './theme';

test('normalizeTheme accepts dark/light and defaults any invalid value to dark', () => {
  assert.equal(THEME_STORAGE_KEY, 'ui_theme');
  assert.equal(normalizeTheme('dark'), 'dark');
  assert.equal(normalizeTheme('light'), 'light');
  assert.equal(normalizeTheme('auto'), 'dark');
  assert.equal(normalizeTheme(null), 'dark');
  assert.equal(normalizeTheme(undefined), 'dark');
  assert.equal(normalizeTheme(42), 'dark');
});

test('getInitialTheme, applyTheme, loadTheme, and saveTheme degrade safely without DOM or chrome APIs', async () => {
  assert.equal(getInitialTheme(), 'dark');
  assert.doesNotThrow(() => applyTheme('light'));
  assert.doesNotThrow(() => applyTheme('dark'));
  assert.equal(await loadTheme(), 'dark');
  assert.equal(await saveTheme('light'), 'light');
});
