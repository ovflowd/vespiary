/** @import { FinalizeResult } from '#executor/types.d.ts' */

import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  clean,
  jailHome,
  jailJob,
} from '#executor/__tests__/fixtures/jail-home.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { git } from '#test/executor.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { FinalizeInput, Workspace } from '#executor/types.d.ts' */

const PATH = process.env.PATH ?? '/usr/bin:/bin';
const SOURCES = new URL('../../../', import.meta.url).pathname;

/**
 * Puts a program in front of git that records what it is started with. The jail
 * has a search path of its own, so git in it never comes here.
 *
 * @param {TestContext} t - Restores the search path
 * @param {string} home - Where to put it
 * @returns {Promise<() => Promise<string[]>>} Reads the record
 */
const recordGit = async (t, home) => {
  const bin = join(home, 'recorder');
  const log = join(bin, 'log');
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
printf '%s|%s|%s|%s|%s\\n' "$PWD" "$GIT_DIR" "$GIT_WORK_TREE" "$GIT_OBJECT_DIRECTORY" "$(echo "$*" | tr '\\n' ' ')" >>'${log}'
PATH='${PATH}' exec git "$@"
`,
    { mode: 0o700 }
  );
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
  });
  return async () => {
    const text = await readFile(log, 'utf8');
    return text.split('\n').filter(Boolean);
  };
};

/**
 * What the daemon does with Git for a project: work of a job and its push, its
 * review, an integration with a conflict, and the janitor.
 *
 * @param {NonNullable<Awaited<ReturnType<typeof jailHome>>>} h - Workspaces
 * @returns {Promise<{ conflict: string }>} What the integration found
 */
const live = async h => {
  const { manager, project, root, paths, deps } = h;
  /** @param {string} id - Job
   * @param {Workspace} workspace - Its checkout
   * @param {object} [fields] - More for the end
   * @returns {Promise<FinalizeResult>}
   */
  const finish = (id, workspace, fields = {}) =>
    manager.finalize(
      /** @type {FinalizeInput} */ (
        /** @type {unknown} */ ({
          workspace,
          job: jailJob(id),
          gitUser: { name: 'Vespiary', email: 'v@example.com' },
          signing: null,
          push: false,
          ...fields,
        })
      )
    );

  const base = git(root, ['rev-parse', 'main']);
  const work = await h.prepare('j_work');
  await writeFile(join(work.root, 'README.md'), 'work of the job\n');
  await writeFile(join(work.root, 'new.txt'), 'new\n');
  const done = await finish('j_work', work, {
    push: true,
    project,
    branchRules: [],
  });
  assert.equal(done.error, null);
  assert.equal(done.committed, true);

  const metadata = { reviewCommit: done.commit, reviewBase: base };
  const review = await h.prepare('j_review', {
    kind: 'review',
    mode: 'ro',
    parentId: 'j_work',
    metadata,
  });
  assert.deepEqual(review.reviewFiles, ['README.md', 'new.txt']);

  await writeFile(join(root, 'README.md'), 'the target moved\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'target']);
  const target = git(root, ['rev-parse', 'main']);
  const queued = {
    createdBy: 'merge-queue',
    baseRef: target,
    metadata: {
      mergeMethod: 'squash',
      replayChange: true,
      mergeHead: done.commit,
      reviewedBase: base,
    },
  };
  const checkout = await h.prepare('j_queue', queued);
  const integrated = await finish('j_queue', checkout, {
    job: jailJob('j_queue', queued),
  });
  assert.equal(integrated.error, null);

  // A file project's repository, and a folder of the owner's.
  const files = createSourceGit(deps.env);
  const snapshot = paths.repo('files');
  await mkdir(snapshot, { mode: 0o700 });
  await files.run(['init', '--quiet'], { cwd: snapshot });
  await writeFile(join(snapshot, 'file'), 'content');
  await files.run(['add', '--all'], { cwd: snapshot });
  const listed = await files.run(['ls-files', '-s'], { cwd: snapshot });
  const blob = await files.blob(snapshot, listed.split(' ')[1]);
  assert.equal(String(blob), 'content');
  await chmod(join(root, '.git'), 0o755);
  await manager.prepare(
    jailJob('j_folder'),
    /** @type {typeof project} */ ({
      ...project,
      id: 'p_folder',
      name: 'folder',
      sourceKind: 'path',
    })
  );

  await rm(work.root, { recursive: true });
  await h.prepare('j_next');
  return { conflict: String(integrated.replay?.hunks[0]?.incoming) };
};

for (const isolated of [true, false]) {
  it(`starts git ${isolated ? 'only in the jail' : 'as it is without a user for jobs'} where jobs can write`, async t => {
    const h = await jailHome(t, { isolated });
    if (!h) {
      return;
    }
    const recorded = await recordGit(t, h.home);
    h.deps.env.PATH = String(process.env.PATH);

    const { conflict } = await live(h);
    assert.equal(conflict, 'work of the job\n');
    const report = await clean(t, h);
    const kept = report.actions.filter(action => action.what === 'worktree');
    assert.ok(kept.some(action => action.done));

    const lines = await recorded();
    // The remote is the owner's repository itself here.
    const reached = lines.filter(
      line =>
        line.includes(h.paths.reposDir) ||
        line.includes(h.paths.worktreesDir) ||
        line.startsWith(`${h.root}|`)
    );
    assert.ok(lines.length > 0);
    if (isolated) {
      assert.deepEqual(reached, []);
    } else {
      assert.ok(reached.length > 20);
    }
  });
}

it('keeps every checkout that is still there', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const kept = await h.prepare('j_kept');
  const deleted = await h.prepare('j_deleted');
  const registry = join(String(kept.commonDir), 'worktrees');
  await rm(deleted.root, { recursive: true });
  await symlink(h.home, join(registry, 'j_link'));
  await h.prepare('j_next');
  // Git would tidy up behind the link, so it is gone before that.
  const names = await readdir(registry);
  assert.deepEqual(names.toSorted(), ['j_kept', 'j_next']);
  const key = await readFile(join(h.home, 'master.key'), 'utf8');
  assert.match(key, /made-up/);
});

it('starts git nowhere else in the source', async () => {
  const names = await readdir(SOURCES, { recursive: true });
  const found = [];
  for (const name of names) {
    if (!name.endsWith('.mjs') || name.includes('__tests__')) {
      continue;
    }
    const text = await readFile(join(SOURCES, name), 'utf8');
    if (/(?:spawn|execFile|runCommand|Async)\(\s*'git'/.test(text)) {
      found.push(name);
    }
  }
  // The jail asks git for settings, logins and addresses, away from any job.
  assert.deepEqual(found.toSorted(), [
    'executor/git-jail/remote.mjs',
    'executor/git-jail/settings.mjs',
    'executor/git-jail/user.mjs',
    'executor/git.mjs',
  ]);
});
