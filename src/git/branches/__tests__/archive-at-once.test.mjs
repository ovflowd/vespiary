import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import * as git from '#executor/git.mjs';
import { tempDirectory } from '#test/temp.mjs';

/** How many `git init` run at once, and the most there were. */
const inits = { now: 0, most: 0 };

mock.module('#executor/git.mjs', {
  namedExports: {
    ...git,
    /**
     * Git, with each `init` held for a moment so that two would overlap.
     *
     * @type {typeof git.git}
     */
    git: async (args, options) => {
      if (args[0] !== 'init') {
        return git.git(args, options);
      }

      inits.now += 1;
      inits.most = Math.max(inits.most, inits.now);

      try {
        await sleep(20);

        return await git.git(args, options);
      } finally {
        inits.now -= 1;
      }
    },
  },
});

const { archive } = await import('../archive.mjs');

it('opens one new recovery store from several cleanups at once', async () => {
  await using home = await tempDirectory('v-archive-');
  const project = { id: 'p', source: 'https://example.com/a.git' };

  await Promise.all(
    Array.from({ length: 4 }, () => archive(home.path, project, {}))
  );

  assert.equal(inits.most, 1);
});
