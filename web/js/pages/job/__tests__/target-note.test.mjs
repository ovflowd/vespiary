import assert from 'node:assert/strict';
import { it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/jobs/j1' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { TargetNote } = await import('../job-details.mjs');

/**
 * Every string under a node, joined.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string} Its text
 */
const text = node => {
  if (node === null || typeof node !== 'object') {
    return node === null || node === undefined ? '' : String(node);
  }
  if (Array.isArray(node)) {
    return node.map(text).join('');
  }
  return text(node.props?.children);
};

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
