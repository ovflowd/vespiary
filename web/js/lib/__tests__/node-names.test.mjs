import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nodeNames } from '../node-names.mjs';

describe('nodeNames', () => {
  it('shortens names that start alike, in the order of their numbers', () => {
    assert.equal(
      nodeNames(['build-10', 'build-2', 'build-1']),
      'build-1, -2, -10'
    );
  });

  it('keeps names that only look alike', () => {
    assert.equal(nodeNames(['studio', 'mac-1']), 'mac-1, studio');
    assert.equal(nodeNames(['a-b-1', 'a-b']), 'a-b, a-b-1');
    assert.equal(nodeNames(['studio', '-1']), '-1, studio');
  });

  it('lists a name once, and counts the rest of a long list', () => {
    assert.equal(nodeNames(['mac', 'mac']), 'mac');
    assert.equal(
      nodeNames(Array.from({ length: 9 }, (_, index) => `s-${index + 1}`)),
      's-1, -2, -3, -4, -5, -6 and 3 more'
    );
  });
});
