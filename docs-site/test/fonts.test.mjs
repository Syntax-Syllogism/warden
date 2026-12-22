import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));

test('documentation build serves fonts locally', () => {
  const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(
    files.some((entry) => entry.name.endsWith('.html')),
    'Expected generated documentation pages'
  );
  assert.ok(
    files.some((entry) => entry.name.endsWith('.woff2')),
    'Expected bundled web fonts'
  );

  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    const contents = readFileSync(path);
    assert.ok(
      !contents.includes('fonts.googleapis.com') && !contents.includes('fonts.gstatic.com'),
      `Remote font reference in ${path}`
    );
  }
});
