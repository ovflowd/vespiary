import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { checksOf, queueJob, tryLabel } from '../queue-titles.mjs';

const ID = 'j_01mah4qdffn3w8k2v5x7z9';
const BASE = 'a'.repeat(40);
const CHANGE = 'b'.repeat(40);

describe('queueJob', () => {
  it('names every job the merge queue titles after an id or a commit', async () => {
    const folder = join(import.meta.dirname, '../../../../src/git');
    const files = await readdir(folder);
    const titles = [];
    for (const file of files.filter(name => name.endsWith('.mjs'))) {
      const text = await readFile(join(folder, file), 'utf8');
      for (const match of text.matchAll(
        /title: `([^`$]+)\$\{(ref|e\.id|job\.id|job\.parentId)\}`/g
      )) {
        titles.push(`${match[1]}${match[2] === 'ref' ? BASE : ID}`);
      }
      const choice = /title: \(review \? '([^']+)' : '([^']+)'\) \+ e\.id/.exec(
        text
      );
      titles.push(...(choice?.slice(1).map(start => start + ID) ?? []));
    }
    assert.equal(titles.length, 8);
    for (const title of titles) {
      const { name } = queueJob(title) ?? {};
      assert.ok(name, title);
      assert.doesNotMatch(name, /j_|[a-f0-9]{7}/);
    }
  });

  it('keeps the commit of a check and tells agents from commands', () => {
    assert.deepEqual(queueJob(`Check ${BASE}`), {
      name: 'Checks',
      commit: BASE,
      agent: false,
    });
    assert.equal(queueJob(`Conflict repair ${ID}`)?.agent, true);
  });

  it('leaves titles of people alone', () => {
    for (const title of [
      'Check: do the SQLite upgrades keep every draft?',
      'Check 9f12ab7',
      `Integrate ${ID} and test it`,
      'Integrate the new parser',
      '',
    ]) {
      assert.equal(queueJob(title), null, title);
    }
  });
});

describe('checksOf', () => {
  const integration = { title: `Integrate ${ID}`, baseRef: BASE };

  it('tells the target from the change by the base of an integration', () => {
    const name = checksOf([integration], { target: 'main' });
    assert.equal(name(BASE), 'Checks of main');
    assert.equal(name(CHANGE), 'Checks of the change');
  });

  it('uses the base of the merge queue entry after the target moved', () => {
    const moved = 'c'.repeat(40);
    const name = checksOf([integration], { base: moved, target: 'next' });
    assert.equal(name(moved), 'Checks of next');
  });

  it('does not guess without a base or a branch name', () => {
    assert.equal(checksOf([])(BASE), 'Checks');
    assert.equal(checksOf([integration])(BASE), 'Checks of the target branch');
  });
});

it('counts tries from the second one on', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 22].map(tryLabel), [
    '',
    '2nd try',
    '3rd try',
    '4th try',
    '11th try',
    '22nd try',
  ]);
});
