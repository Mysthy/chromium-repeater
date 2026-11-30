import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { EMPTY_SCOPE, inScope, type Scope } from '../../core/scope';
import { addHostToScope, extractScopeRuleFromUrl, isHostInIncludeRules } from './scope-helper';

describe('popup scope helper', () => {
  test('extracts normalized host rules from http/https URLs and rejects browser-internal URLs', () => {
    assert.deepEqual(extractScopeRuleFromUrl('https://API.Example.Test/v1/items?a=1'), {
      enabled: true,
      protocol: 'any',
      host: 'api.example.test',
    });
    assert.deepEqual(extractScopeRuleFromUrl('https://example.test:443/home'), {
      enabled: true,
      protocol: 'any',
      host: 'example.test',
    });
    assert.deepEqual(extractScopeRuleFromUrl('http://localhost:8080/api'), {
      enabled: true,
      protocol: 'any',
      host: 'localhost',
      port: 8080,
    });
    assert.deepEqual(extractScopeRuleFromUrl('*.staging.test'), {
      enabled: true,
      protocol: 'any',
      host: '*.staging.test',
    });

    assert.equal(extractScopeRuleFromUrl('chrome://extensions'), null);
    assert.equal(extractScopeRuleFromUrl('chrome-extension://abcdef/app.html'), null);
    assert.equal(extractScopeRuleFromUrl('about:blank'), null);
    assert.equal(extractScopeRuleFromUrl(''), null);
    assert.equal(extractScopeRuleFromUrl('not a valid host'), null);
  });

  test('adds host rule without creating duplicates and re-enables disabled matching rule', () => {
    const first = addHostToScope(EMPTY_SCOPE, 'https://target.example.test/login');
    assert.equal(first.added, true);
    assert.equal(first.scope.include.length, 1);
    assert.equal(isHostInIncludeRules(first.scope, 'https://TARGET.example.test/other'), true);
    assert.equal(inScope('https://target.example.test/api', first.scope), true);
    assert.equal(inScope('https://other.test/api', first.scope), false);

    // Adding the same host again (different case / path) does not duplicate.
    const dup = addHostToScope(first.scope, 'http://TARGET.example.test/dashboard');
    assert.equal(dup.added, false);
    assert.equal(dup.scope.include.length, 1);

    // Different custom port is treated as a distinct rule.
    const customPort = addHostToScope(first.scope, 'https://target.example.test:8443/');
    assert.equal(customPort.added, true);
    assert.equal(customPort.scope.include.length, 2);

    // Disabled existing rule is re-enabled in place rather than duplicated.
    const disabledScope: Scope = {
      include: [{ enabled: false, protocol: 'any', host: 'target.example.test' }],
      exclude: [{ enabled: true, protocol: 'any', host: 'logout.example.test' }],
    };
    const reenabled = addHostToScope(disabledScope, 'https://target.example.test/');
    assert.equal(reenabled.added, true);
    assert.equal(reenabled.scope.include.length, 1);
    assert.equal(reenabled.scope.include[0].enabled, true);
    assert.equal(reenabled.scope.exclude.length, 1);
  });
});
