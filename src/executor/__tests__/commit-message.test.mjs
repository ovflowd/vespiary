import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';

import { commitAll, isolated, job } from './fixtures/checkout.mjs';

/** @import {TestContext} from 'node:test' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {Workspace} from '#executor/types.d.ts' */

/**
 * A project whose target has only typed subjects, and a job branch with a
 * commit that has none, as earlier releases wrote them.
 *
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<Awaited<ReturnType<typeof isolated>> & {root:Job,workspace:Workspace}>} The lab, its first job and that job's checkout
 */
const untypedBranch = async t => {
  const lab = await isolated(t);
  git(lab.source, ['commit', '-q', '--amend', '-m', 'chore: start']);
  const root = job('j_root', { title: 'Address logic in a.mjs' });
  const workspace = await lab.manager.prepare(root, lab.project);
  await writeFile(join(workspace.cwd, 'a.mjs'), 'one\n');
  commitAll(workspace.cwd, 'Address logic in a.mjs');
  return { ...lab, root, workspace };
};

/**
 * @param {string} cwd - Checkout
 * @returns {string} Newest subject
 */
const subject = cwd => git(cwd, ['log', '-1', '--format=%s']);

it('follows the subjects of the target, not those of the job branch', async t => {
  const { finalize, root, workspace } = await untypedBranch(t);
  // A file with the name of the commit makes Git ask which one is meant.
  await writeFile(join(workspace.cwd, String(workspace.baseCommit)), 'two\n');
  const { error, committed } = await finalize(workspace, root);
  assert.equal(error, null);
  assert.equal(committed, true);
  assert.equal(subject(workspace.cwd), 'fix: Address logic in a.mjs');
});

it('does so for a fix that continues such a branch', async t => {
  const { finalize, manager, project, root, workspace } =
    await untypedBranch(t);
  const { branch } = workspace;
  const fixCommit = git(workspace.cwd, ['rev-parse', 'HEAD']);
  const fix = job('j_fix', {
    title: 'Fix Address logic in a.mjs',
    createdBy: 'review-autopilot',
    parentId: root.id,
    branch,
    autopilot: { root: root.id, rootTitle: root.title },
    metadata: { fixBranch: branch, fixOf: root.id, fixCommit },
  });
  const continued = await manager.prepare(fix, project);
  await writeFile(join(continued.cwd, 'b.mjs'), 'two\n');
  const { error, committed } = await finalize(continued, fix);
  assert.equal(error, null);
  assert.equal(committed, true);
  assert.equal(subject(continued.cwd), 'fix: Address logic in a.mjs');
});

it('keeps a plain title where the target has plain subjects', async t => {
  const { finalize, manager, project } = await isolated(t);
  const task = job('j_plain', { title: 'Fix the login form' });
  const workspace = await manager.prepare(task, project);
  // More typed subjects than the sample is long.
  for (let i = 0; i < 11; i++) {
    git(workspace.cwd, ['commit', '-q', '--allow-empty', '-m', `fix: ${i}`]);
  }
  await writeFile(join(workspace.cwd, 'b.mjs'), 'two\n');
  const { error } = await finalize(workspace, task);
  assert.equal(error, null);
  assert.equal(subject(workspace.cwd), 'Fix the login form');
});
