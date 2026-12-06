import assert from 'node:assert/strict';
import { test } from 'vitest';
import { OfflineCollaboratorProvider } from './offline-provider';

test('offline provider is never configured', () => {
  const provider = new OfflineCollaboratorProvider();
  assert.equal(provider.isConfigured, false);
});

test('offline provider poll() resolves to an empty list', async () => {
  const provider = new OfflineCollaboratorProvider();
  provider.register('abc');
  provider.register('ABC'); // same token, case-insensitive
  provider.register('def');
  assert.deepEqual(await provider.poll(), []);
  assert.equal(provider.registeredCount, 2);
});
