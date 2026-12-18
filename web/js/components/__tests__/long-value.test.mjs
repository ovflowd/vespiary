import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { splitTail } from '../long-value.mjs';

describe('splitTail', () => {
  it('keeps a path’s last segment in view', () => {
    assert.deepEqual(
      splitTail('/var/lib/vespiary/worktrees/acme-web/j_01ma29xsnc'),
      ['/var/lib/vespiary/worktrees/acme-web', '/j_01ma29xsnc']
    );
  });

  it('keeps the last characters of a value whose last segment is long', () => {
    const value = `feature/${'x'.repeat(40)}`;
    const [start, end] = splitTail(value);
    assert.equal(end.length, 10);
    assert.equal(start + end, value);
  });

  it('keeps a short value whole', () => {
    assert.deepEqual(splitTail('main'), ['', 'main']);
  });
});
