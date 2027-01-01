import assert from 'node:assert/strict';
import { it } from 'node:test';

import { stubWindow } from '../../__tests__/window.mjs';

// The router reads the location when it loads.
stubWindow('#/projects');
const { Repair } = await import('../check-history.mjs');

it('claims no repair where a job only closed the follow-up', () => {
  const repair = { state: /** @type {const} */ ('watching'), at: 1 };
  const node = /** @type {any} */ (Repair({ repair }));
  assert.match(String(node.props.children[0]), /^Closed/);
});
