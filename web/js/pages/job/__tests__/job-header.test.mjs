import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stubWindow } from '../../../__tests__/window.mjs';

// The router reads the location when it loads.
stubWindow('#/jobs/j1');
const { firstLine } = await import('../job-header.mjs');

describe('firstLine', () => {
  it('gives the first line with text, trimmed', () => {
    assert.equal(firstLine('\n  \n  Fix the test.  \nMore.'), 'Fix the test.');
  });

  it('gives an empty line for no prompt', () => {
    assert.equal(firstLine(''), '');
    assert.equal(firstLine(null), '');
  });
});
