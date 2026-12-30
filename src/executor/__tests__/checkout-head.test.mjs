import assert from 'node:assert/strict';
import { rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { git } from '#test/executor.mjs';

import { finalizeWorkspace } from '../finalize.mjs';
import { repairCommit } from '../replay.mjs';
import {
  createWorkspaceContext,
  worktreeOptions,
} from '../workspace-context.mjs';
import { leftWork } from './fixtures/left-work.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { FinalizeInput, FinalizeResult, WorkspaceContext } from '../types.d.ts' */
/** @import { Work } from './fixtures/left-work.mjs' */

const SIGNATURE =
  '-----BEGIN SSH SIGNATURE-----\nmade-up\n-----END SSH SIGNATURE-----\n';

const gitUser = { name: 'Demo', email: 'demo@example.com' };

/**
 * A checkout of a folder of the owner, who has a branch of their own that jobs
 * cannot write.
 *
 * @param {TestContext} t - Cleanup
 * @returns {Promise<any>} The folder and helpers, or null without a sandbox
 */
const setup = async t => {
  const work = await leftWork(t);
  if (!work) {
    return null;
  }
  const owner = join(work.common, '..');
  git(owner, ['switch', '-q', '-c', 'feature']);
  git(owner, ['commit', '-q', '--allow-empty', '-m', 'owner: private work']);
  git(owner, ['switch', '-q', 'main']);
  const gitDir = String(work.workspace.gitDir);

  return {
    ...work,
    owner,
    gitDir,
    /** @param {string} name - Branch of the owner
     * @returns {string} Its commit */
    tip: name => git(owner, ['rev-parse', `refs/heads/${name}`]),
    /** @param {string} name - Branch that the checkout's HEAD gets
     * @returns {Promise<void>} When it is written */
    point: name => writeFile(join(gitDir, 'HEAD'), `ref: refs/heads/${name}\n`),
    context: createWorkspaceContext(work.deps),
  };
};

/**
 * Finalizes with signing by the daemon.
 *
 * @param {Work & { context: WorkspaceContext }} work - What a job left
 * @param {() => Promise<void>} [meanwhile] - What happens while it signs
 * @returns {Promise<FinalizeResult>} The outcome
 */
const sealed = ({ context, workspace }, meanwhile = async () => {}) =>
  finalizeWorkspace(
    context,
    /** @type {FinalizeInput} */ (
      /** @type {unknown} */ ({
        workspace,
        push: false,
        pushEnv: {},
        signing: null,
        gitUser,
        seal: {
          sign: async () => {
            await meanwhile();
            return SIGNATURE;
          },
          fetched: false,
          check() {},
          record: async () => {},
        },
        job: {
          id: 'j_work',
          title: 'work',
          provider: 'claude',
          mode: 'rw',
          kind: 'agent',
          baseRef: null,
          branch: workspace.branch,
          metadata: { finalCommits: {} },
        },
      })
    )
  );

describe('the refs that the daemon writes for a checkout', () => {
  it('leaves a branch of the owner that the checkout names', async t => {
    const work = await setup(t);
    if (!work) {
      return;
    }
    await rm(join(work.workspace.root, 'file'));
    await work.point('feature');
    const before = work.tip('feature');

    const result = await sealed(work);

    assert.equal(work.tip('feature'), before);
    assert.match(String(result.error), /jobs cannot change it/);
  });

  for (const [name, fails] of /** @type {const} */ ([
    ['the final commits', false],
    ['the commits taken back', true],
  ])) {
    it(`writes ${name} to the branch read before, whatever HEAD names then`, async t => {
      const work = await setup(t);
      if (!work) {
        return;
      }
      const main = work.tip('main');

      const result = await sealed(work, async () => {
        await work.point('main');
        if (fails) {
          throw new Error('no signature');
        }
      });

      assert.equal(work.tip('main'), main);
      const own = work.tip(String(work.workspace.branch));
      assert.equal(own, result.commit ?? work.workspace.baseCommit);
    });

    it(`keeps ${name} from a link in place of the checkout's Git folder`, async t => {
      const work = await setup(t);
      if (!work) {
        return;
      }
      const main = work.tip('main');
      let swapped = false;
      git(work.workspace.root, [
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'draft',
      ]);

      await sealed(work, async () => {
        if (!swapped) {
          swapped = true;
          await rename(work.gitDir, `${work.gitDir}-aside`);
          await symlink('..', work.gitDir);
        }
        if (fails) {
          throw new Error('no signature');
        }
      });

      assert.equal(work.tip('main'), main);
    });
  }

  it("moves the job's branch itself, not what it names", async t => {
    const work = await setup(t);
    if (!work) {
      return;
    }
    const { root, branch } = work.workspace;
    await rm(join(root, 'file'));
    const before = work.tip('feature');
    git(root, ['checkout', '-q', '--detach', 'feature']);
    git(root, ['commit', '-q', '--allow-empty', '-m', 'agent: draft']);
    git(root, ['symbolic-ref', `refs/heads/${branch}`, 'refs/heads/feature']);

    const result = await sealed(work);

    assert.equal(result.error, null);
    assert.equal(work.tip('feature'), before);
  });

  it('restores a pending merge without writing through AUTO_MERGE', async t => {
    const work = await setup(t);
    if (!work) {
      return;
    }
    const merge = String(work.workspace.baseCommit);
    await writeFile(join(work.gitDir, 'MERGE_HEAD'), `${merge}\n`);
    const name = () =>
      writeFile(join(work.gitDir, 'AUTO_MERGE'), 'ref: refs/heads/feature\n');
    await name();
    let later = '';

    const result = await sealed(work, async () => {
      git(work.owner, ['switch', '-q', 'feature']);
      git(work.owner, ['commit', '-q', '--allow-empty', '-m', 'owner: more']);
      git(work.owner, ['switch', '-q', 'main']);
      later = work.tip('feature');
      await name();
      throw new Error('no signature');
    });

    assert.match(String(result.error), /no signature/);
    assert.equal(work.tip('feature'), later);
  });

  for (const [name, live] of /** @type {const} */ ([
    ['ORIG_HEAD names', false],
    ['HEAD names meanwhile', true],
  ])) {
    it(`repairs without moving a branch that ${name}`, async t => {
      const work = await setup(t);
      if (!work) {
        return;
      }
      const { workspace, context, gitDir } = work;
      const options = worktreeOptions(context, workspace);
      const start = String(workspace.baseCommit);
      const base = git(work.owner, ['rev-parse', `${start}^`]);
      git(workspace.root, ['add', 'file']);
      git(workspace.root, ['commit', '-q', '-m', 'agent: repair']);
      const kept = live ? 'main' : 'feature';
      if (!live) {
        await writeFile(join(gitDir, 'ORIG_HEAD'), 'ref: refs/heads/feature\n');
      }
      const before = work.tip(kept);
      /** @type {WorkspaceContext} */
      const watched = {
        ...context,
        run: async (args, at) => {
          if (live && ['reset', 'update-ref'].some(c => args.includes(c))) {
            await work.point('main');
          }
          const out = await context.run(args, at);
          return out;
        },
      };

      const repaired = repairCommit(
        watched,
        /** @type {FinalizeInput} */ (
          /** @type {unknown} */ ({
            workspace,
            gitUser,
            signing: null,
            job: { metadata: { repairFrom: base, mergeHead: start } },
          })
        ),
        options
      );
      // A commit refuses the other branch.
      await (live ? repaired.catch(() => {}) : repaired);

      assert.equal(work.tip(kept), before);
    });
  }
});
