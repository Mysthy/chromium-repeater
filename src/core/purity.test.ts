import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'vitest';

test('core and shared modules do not access browser extension globals', async () => {
  async function check(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await check(path);
      else if (entry.name.endsWith('.ts')) assert.ok(!(await readFile(path, 'utf8')).includes('chrome' + '.'), path);
    }
  }
  await check(fileURLToPath(new URL('.', import.meta.url)));
  await check(fileURLToPath(new URL('../shared/', import.meta.url)));
});
