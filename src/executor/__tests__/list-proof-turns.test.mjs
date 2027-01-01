import assert from 'node:assert/strict';
import { it } from 'node:test';

import { resolveHunks } from '../conflict-hunks.mjs';

/** @import { Hunk } from '../conflict-hunks.mjs' */

it('lets other work run between the parses that prove a list conflict', async () => {
  const head = '# Changes\n\n';
  const text = `${head}<<<<<<< a\n- from main\n||||||| base\n=======\n- from work\n>>>>>>> b\n- kept\n`;
  const originals = [
    `${head}- from main\n- kept\n`,
    `${head}- from work\n- kept\n`,
  ];
  let turns = 0;
  let proving = true;
  const count = () => {
    if (proving) {
      turns += 1;
      setImmediate(count);
    }
  };
  setImmediate(count);

  /** @type {Hunk[]} */
  const hunks = [];
  await resolveHunks(text, 'CHANGELOG.md', hunks, { originals });
  proving = false;

  assert.equal(hunks[0].verifiedList, true);
  // A document of the largest size takes seconds to parse five times at once.
  assert.ok(turns >= 4, `${turns} turns`);
});
