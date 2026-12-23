import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/help/markdown' },
  addEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  history: { replaceState() {} },
});
const { forWriters } = await import('../markdown-help.mjs');

it('shows the guide without its title and its part for developers', async () => {
  const source = await readFile('docs/markdown.md', 'utf8');
  const shown = forWriters(source);

  assert.match(shown, /^Use Markdown in job results/);
  assert.match(shown, /## Security and preview limits/);
  assert.doesNotMatch(shown, /^# /m);
  assert.doesNotMatch(shown, /resolveReference/);
});
