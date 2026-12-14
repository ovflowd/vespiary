import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { collapseWhitespace, namesById, truncate } from '../text.mjs';

describe('text helpers', () => {
  it('truncates with an ellipsis', () => {
    assert.equal(truncate('abcdef', 4), 'abc…');
    assert.equal(truncate('abc', 4), 'abc');
  });

  it('collapses whitespace', () => {
    assert.equal(collapseWhitespace('  a\n\tb  c '), 'a b c');
  });

  it('maps ids to names', () => {
    assert.deepEqual(
      namesById([{ id: 'p_1', name: 'web' }]),
      new Map([['p_1', 'web']])
    );
  });
});
