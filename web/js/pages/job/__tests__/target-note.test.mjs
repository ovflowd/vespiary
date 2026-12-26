import assert from 'node:assert/strict';
import { it } from 'node:test';

import { stubWindow } from '../../../__tests__/window.mjs';
import { joinedText as text } from './joined-text.mjs';

// The router reads the location when it loads.
stubWindow('#/jobs/j1');
const { TargetNote } = await import('../job-details.mjs');

const baseCommit = 'a'.repeat(40);
const targetCommit = 'b'.repeat(40);

it('says what a branch was checked on when its target moved', () => {
  assert.equal(TargetNote({ metadata: { baseCommit } }), null);
  assert.equal(TargetNote({}), null);
  const moved = text(TargetNote({ metadata: { baseCommit, targetCommit } }));
  assert.equal(
    moved.replaceAll(/\s+/g, ' ').trim(),
    'Checked on aaaaaaa. The target has moved to bbbbbbb since.'
  );
  const conflicting = text(
    TargetNote({
      metadata: { baseCommit, targetCommit, targetConflicts: ['a', 'b'] },
    })
  );
  assert.match(conflicting, /Conflicts with the target in a, b\./);
});
