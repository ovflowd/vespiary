import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DiffContent } from '../diff-view.mjs';

it('says that a file read as text was cut short', () => {
  const diff = { binary: true, truncated: true, patch: '@@ -0,0 +1 @@\n+a' };

  const view = JSON.stringify(DiffContent({ diff, path: 'a.js' }));

  assert.match(view, /Cut short/);
});
