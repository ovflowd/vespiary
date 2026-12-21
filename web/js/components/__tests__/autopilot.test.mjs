import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

it('uses SVG instead of glyph icons in the review loop', async () => {
  const source = await readFile(
    new URL('../autopilot.mjs', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(source, /[\u2190-\u2bff\p{So}\p{Co}]/u);
});
