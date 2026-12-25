import assert from 'node:assert/strict';
import { chmod, rm, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { sandboxProblem } from '#test/git-jail.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { syncClone } from '../clone.mjs';
import { dropJail } from '../git-jail/index.mjs';
import { gitEnv, runGit } from '../git.mjs';
import { hostBranches } from '../host-branches.mjs';
import { identity } from '../merge-work.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { addWorktree } from '../worktree.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { WorktreeRequest } from '../types.d.ts' */

it('tells where the host had its branches, from an answer only the daemon can write', async t => {
  // As on a host where the group may write whatever does not say otherwise.
  const mask = process.umask(0o002);
  t.after(() => process.umask(mask));
  const host = await createSourceRepo();
  t.after(() => rm(host, { recursive: true }));
  git(host, ['branch', "it's/one"]);
  git(host, ['tag', '-am', 'first', 'v1']);
  const home = await tempDirectory('vespiary-host-');
  t.after(() => home[Symbol.asyncDispose]());
  const context = createWorkspaceContext({
    paths: createPaths(home.path),
    env: gitEnv({ PATH: process.env.PATH, HOME: home.path }),
    log: createLogger({ level: 'silent' }),
  });
  const project = /** @type {Project} */ ({
    name: 'site',
    source: pathToFileURL(host).href,
  });
  /** @returns {Promise<{ mode: number, at: number, branches: object } | null>} */
  const answer = async () => {
    const repo = await syncClone(context, project);
    const { mode, mtimeMs } = await stat(join(repo, 'fetch-head'));
    const found = await hostBranches(repo);
    assert.equal(found?.at, mtimeMs);
    return (
      found && { ...found, mode, branches: Object.fromEntries(found.branches) }
    );
  };

  const first = git(host, ['rev-parse', 'main']);
  const cloned = await answer();
  assert.deepEqual(cloned?.branches, {
    HEAD: first,
    "it's/one": first,
    main: first,
  });

  git(host, ['commit', '-q', '--allow-empty', '-m', 'news']);
  const main = git(host, ['rev-parse', 'main']);
  const fetched = await answer();
  assert.deepEqual(fetched?.branches, { HEAD: main, "it's/one": first, main });
  if (process.platform === 'win32') {
    return;
  }

  for (const { mode } of [cloned, fetched]) {
    assert.equal(mode & 0o777, 0o600);
  }
  const repo = context.paths.repo('site');
  const file = join(repo, 'fetch-head');
  for (const mode of process.getuid?.() ? [0o660, 0] : [0o660]) {
    await chmod(file, mode);
    const open = await hostBranches(repo);
    assert.equal(open, null);
  }
  await rm(file);
  const missing = await hostBranches(repo);
  assert.equal(missing, null);
  const again = await answer();
  assert.deepEqual(again?.branches, fetched.branches);
});

it('keeps it from a commit of the daemon that a link of a job leads there', async t => {
  const home = await tempDirectory('vespiary-host-');
  t.after(() => home[Symbol.asyncDispose]());
  const paths = createPaths(home.path);
  const missing = await sandboxProblem(paths);
  if (missing) {
    t.skip(missing);
    return;
  }
  t.after(() => dropJail(paths));
  const host = await createSourceRepo();
  t.after(() => rm(host, { recursive: true }));
  const context = createWorkspaceContext({
    paths,
    env: gitEnv({ PATH: process.env.PATH, HOME: home.path }),
    log: createLogger({ level: 'silent' }),
    isolated: true,
  });
  const project = /** @type {Project} */ ({
    name: 'site',
    source: pathToFileURL(host).href,
  });
  const repo = await syncClone(context, project);
  const commonDir = join(repo, '.git');
  const worktree = paths.worktree('site', 'j_work');
  const request = /** @type {WorktreeRequest} */ (
    /** @type {unknown} */ ({
      job: { id: 'j_work', mode: 'rw', branch: null, metadata: {} },
      repoDir: repo,
      worktree,
      remote: true,
      commonDir,
    })
  );
  const { gitDir } = await addWorktree(context, request);
  const at = {
    cwd: worktree,
    env: context.worktreeEnv({ root: worktree, commonDir, gitDir }),
    // The job's text, which has a line like those of a fetch.
    input: `Change\n\n${'a'.repeat(40)}\t\tbranch 'main' of x\n`,
  };
  const before = await hostBranches(repo);
  assert.ok(before?.branches.has('main'));
  const beside = join(repo, 'fetch-head');
  for (const target of ['../../FETCH_HEAD', '../../../fetch-head', beside]) {
    await symlink(target, join(gitDir, 'COMMIT_EDITMSG'));
    // Git writes the text through the link before it sees that nothing is new.
    const commit = [...identity, 'commit', '--quiet', '-F', '-'];
    const { code, stderr } = await runGit(commit, at);
    assert.equal(code, 1, stderr);
    const after = await hostBranches(repo);
    assert.deepEqual(after, before, target);
    await rm(join(gitDir, 'COMMIT_EDITMSG'));
  }
});
