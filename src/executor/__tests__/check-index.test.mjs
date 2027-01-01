/** @import { Context } from '../check-command.mjs' */
/** @import { TestContext } from 'node:test' */

import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';

import { withResolutionsStaged } from '../check-index.mjs';
import { confirmationFile } from '../merge-work.mjs';
import { createSupervisor } from '../supervisor.mjs';

/** A checkout in a merge with a conflict of text and a modify/delete one.
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<{root:string,merge:string,unmerged:()=>string,seen:()=>Promise<string>}>} It, and what is unmerged in it */
async function conflicted(t) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-index-'));
  t.after(() => temp.remove());
  const root = temp.path;
  /** @param {string[]} files - Written and committed with the same text
   * @param {string} text - Their content */
  const commit = async (files, text) => {
    for (const file of files) {
      await writeFile(join(root, file), `${text}\n`);
    }
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', text]);
  };
  git(root, ['init', '--quiet', '-b', 'main']);
  await commit(['text', 'removed'], 'base');
  git(root, ['checkout', '--quiet', '-b', 'topic']);
  await commit(['text', 'removed'], 'main');
  git(root, ['checkout', '--quiet', 'main']);
  git(root, ['rm', '--quiet', 'removed']);
  await commit(['text'], 'job');
  const merge = git(root, ['rev-parse', 'topic']);
  assert.throws(() => git(root, ['merge', merge]));
  await writeFile(join(root, 'text'), 'both\n');
  const supervisor = createSupervisor({
    cancelGraceMs: 1000,
    stopFile: join(root, '.git', 'stop'),
  });
  t.after(() => supervisor[Symbol.dispose]());
  const context = /** @type {Context} */ (
    /** @type {unknown} */ ({
      supervisor,
      run: {
        env: { PATH: process.env.PATH },
        checkDirs: { HOME: join(root, '.git') },
        files: { scratch: join(root, '.git') },
        spec: { gate: { env: ['PATH'] }, workspaceRoot: root },
      },
    })
  );
  const unmerged = () => git(root, ['diff', '--name-only', '--diff-filter=U']);
  return {
    root,
    merge,
    unmerged,
    /** @returns {Promise<string>} What a check finds unmerged */
    seen: () => withResolutionsStaged(context, async () => unmerged()),
  };
}

it('stages conflicts for checks only as the daemon would, and takes it back', async t => {
  const { root, merge, unmerged, seen } = await conflicted(t);
  const index = join(root, '.git', 'index');
  const before = await readFile(index);
  const unconfirmed = await seen();
  assert.equal(unconfirmed, 'removed\ntext');
  const confirmation = join(root, '.git', confirmationFile(merge));
  await writeFile(confirmation, '');
  const confirmed = await seen();
  assert.equal(confirmed, '');
  assert.equal(unmerged(), 'removed\ntext');
  const after = await readFile(index);
  assert.deepEqual(after, before);
  await rm(join(root, 'removed'));
  const deleted = await seen();
  assert.equal(deleted, '');
  assert.equal(unmerged(), 'removed\ntext');
});
