import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

// GitHub keeps the tag of an immutable release reserved after it is deleted,
// so pushing one of these again fails. Add the version of any release you delete.
const RETIRED = new Set([
  '0.2.0',
  ...Array.from({ length: 12 }, (_, i) => `0.3.0-rc.${i + 1}`),
]);

describe('release version', () => {
  it('is not one whose tag GitHub refuses', async () => {
    const file = new URL('../../package.json', import.meta.url);
    const manifest = await readFile(file, 'utf8');
    const { version } = JSON.parse(manifest);
    assert.ok(
      !RETIRED.has(version),
      `${version} was released before: take the next number`
    );
  });
});
