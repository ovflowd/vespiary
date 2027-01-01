import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DiffContent } from '../diff-view.mjs';

it('says that a file read as text was cut short', () => {
  const diff = { binary: true, truncated: true, patch: '@@ -0,0 +1 @@\n+a' };

  const view = JSON.stringify(DiffContent({ diff, path: 'a.js' }));

  assert.match(view, /Cut short/);
});

it('marks what hides or reorders text in a Markdown preview', () => {
  const diff = {
    patch: '@@ -0,0 +1 @@\n+a',
    markdown: { source: '# Run\u202e this\u200b', truncated: false },
  };

  const view = /** @type {any} */ (DiffContent({ diff, path: 'a.md' }));

  assert.equal(view.props.markdown.source, '# Run\ufffd this\ufffd');
});

it('keeps the first heading of a Markdown file with a byte order mark', () => {
  const diff = {
    patch: '@@ -0,0 +1 @@\n+a',
    markdown: { source: '\ufeff# Title\ufeff', truncated: false },
  };

  const view = /** @type {any} */ (DiffContent({ diff, path: 'a.md' }));

  assert.equal(view.props.markdown.source, '# Title\ufffd');
});
