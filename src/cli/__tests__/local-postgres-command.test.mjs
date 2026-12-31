import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { CLI_ENTRY } from '#core/shell.mjs';

/** The paths somebody else than root can change, set by each test. */
const theirs = new Set();

mock.module('#core/owners.mjs', {
  namedExports: {
    othersOnTheWay: (/** @type {string} */ path) =>
      Promise.resolve(theirs.has(path) ? { path, uid: 1000 } : null),
  },
});

const { setupCommand } = await import('../local-postgres.mjs');

describe('the command that sets PostgreSQL up', () => {
  it('has root run it where Node.js and Vespiary are root’s alone', async () => {
    theirs.clear();
    const { command, lists } = await setupCommand('alice');
    assert.match(command, /^sudo .* install postgres --user alice$/);
    assert.equal(lists, false);
  });

  it('only lists the steps where root would run what another user can change', async () => {
    for (const path of [process.execPath, CLI_ENTRY]) {
      theirs.clear();
      theirs.add(path);
      const { command, lists } = await setupCommand('alice');
      assert.doesNotMatch(command, /sudo/, path);
      assert.match(command, / install postgres --user alice --print$/, path);
      assert.equal(lists, true);
    }
  });
});
