import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pathProblem } from '../names.mjs';
import { codeSpan, describeChanges } from '../summary.mjs';

/** @import { FileChange } from '../types.d.ts' */

/**
 * Changes of one action, numbered.
 *
 * @param {FileChange['action']} action - The action
 * @param {number} count - How many
 * @returns {FileChange[]} The changes
 */
const changes = (action, count) =>
  Array.from({ length: count }, (_, i) => ({
    path: `${action}/${String(i).padStart(3, '0')}.txt`,
    action,
  }));

describe('write-back approvals', () => {
  it('lists every delete first, however many files change', () => {
    const set = {
      changes: [...changes('modify', 30), ...changes('delete', 25)],
      skipped: [],
    };
    const { text, set: covered } = describeChanges(set, 2000);
    const lines = text.split('\n');

    assert.equal(lines[0], '30 to add or change, 25 to delete');
    assert.deepEqual(
      lines.slice(1, 26),
      changes('delete', 25).map(change => `delete: \`${change.path}\``)
    );
    assert.match(text, /… and \d+ more added or changed/);
    assert.equal(covered.changes.length, 55);
    assert.ok(text.length <= 2000);
  });

  it('holds back the deletes that do not fit, so none is unseen', () => {
    const set = {
      changes: [...changes('add', 2), ...changes('delete', 40)],
      skipped: [],
    };
    const { text, set: covered } = describeChanges(set, 400);
    const listed = text
      .split('\n')
      .filter(line => line.startsWith('delete: '))
      .map(line => line.slice('delete: `'.length, -1));
    const deletes = covered.changes
      .filter(change => change.action === 'delete')
      .map(change => change.path);

    assert.ok(text.length <= 400);
    assert.ok(listed.length > 0 && listed.length < 40);
    assert.deepEqual(deletes, listed, 'only listed deletes are written');
    assert.equal(
      covered.skipped.filter(
        entry => entry.reason === 'delete not listed in the approval'
      ).length,
      40 - listed.length
    );
    assert.match(text, /more deletes held back/);
    assert.match(text, new RegExp(`^2 to add or change, ${listed.length}`));
  });

  it('says each action in a word and shows each path as code', () => {
    const { text } = describeChanges(
      {
        changes: [
          { path: 'a.txt', action: 'add' },
          { path: 'b.txt', action: 'modify' },
          { path: 'c.txt', action: 'delete' },
        ],
        skipped: [{ path: 'link', reason: 'symbolic link' }],
      },
      2000
    );

    assert.deepEqual(text.split('\n'), [
      '2 to add or change, 1 to delete',
      'delete: `c.txt`',
      'add: `a.txt`',
      'change: `b.txt`',
      'not written: `link` (symbolic link)',
    ]);
  });

  it('fences a path with a run of backticks longer than any inside', () => {
    assert.equal(codeSpan('plain'), '`plain`');
    assert.equal(codeSpan('a`b'), '``a`b``');
    assert.equal(codeSpan('`edge'), '`` `edge ``');
    assert.equal(codeSpan(' both '), '`  both  `');
  });

  it('refuses names that could reorder or break what an approver reads', () => {
    for (const name of [
      'a\u2028b',
      'a\u2029b',
      'a\u0085b',
      'evil\u202Etxt.exe',
      'a\u2066b\u2069',
      'a\u200Fb',
    ]) {
      assert.ok(pathProblem(name), JSON.stringify(name));
    }

    assert.equal(pathProblem('café/naïve.txt'), null);
  });
});
