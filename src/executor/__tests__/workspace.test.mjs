import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { PermanentJobError } from '../errors.mjs';
import { finalizeWorkspace } from '../finalize.mjs';
import { gitEnv } from '../git.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */

/**
 * @param {TestContext} t
 */
async function setup(t) {
  const source = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-ws-'));
  t.after(async () => {
    await rm(source, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  const deps = {
    paths: createPaths(home),
    env: gitEnv({
      PATH: process.env.PATH ?? '',
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    }),
    log: createLogger({ level: 'silent' }),
  };
  return { source, manager: createWorkspaceManager(deps), deps };
}

/**
 * @param {string} id
 * @param {Partial<Job>} [fields]
 * @returns {Job}
 */
const job = (id, fields = {}) =>
  /** @type {Job} */ ({
    id,
    mode: 'rw',
    branch: null,
    baseRef: null,
    ...fields,
  });

/**
 * @param {string} source
 * @returns {Project}
 */
const project = source =>
  /** @type {Project} */ ({
    id: 'p_demo',
    name: 'demo',
    sourceKind: 'path',
    source,
  });

describe('job workspaces', () => {
  it('runs a project that is a folder inside a repository in that folder of the worktree', async t => {
    const { source, manager } = await setup(t);
    await mkdir(join(source, 'pkg'));
    await writeFile(join(source, 'pkg', 'index.js'), 'export {};\n');
    git(source, ['add', 'pkg']);
    git(source, ['commit', '--quiet', '-m', 'pkg']);

    const workspace = await manager.prepare(
      job('j_sub1'),
      project(join(source, 'pkg'))
    );
    assert.equal(workspace.cwd, join(workspace.root, 'pkg'));
    assert.equal(workspace.repoDir, source);
    assert.equal(workspace.branch, 'vespiary/j_sub1');
  });

  it("runs a job's step before its worktree under the project lock", async t => {
    const { source, manager } = await setup(t);
    /** @type {string[]} */
    const order = [];
    const { promise: held, resolve: release } = Promise.withResolvers();
    const first = manager.prepare(
      job('j_lock1', { mode: 'ro' }),
      project(source),
      {},
      async () => {
        order.push('first before');
        await held;
        order.push('first done');
      }
    );
    const second = manager.prepare(
      job('j_lock2', { mode: 'ro' }),
      project(source),
      {},
      async () => {
        order.push('second before');
      }
    );

    await new Promise(resolve => setTimeout(resolve, 20));
    release(undefined);
    await Promise.all([first, second]);
    assert.deepEqual(order, ['first before', 'first done', 'second before']);
  });

  it('treats an untracked folder inside a repository as a plain folder', async t => {
    const { source, manager } = await setup(t);
    await mkdir(join(source, 'scratch'));
    const folder = join(source, 'scratch');
    const ro = await manager.prepare(
      job('j_plain1', { mode: 'ro' }),
      project(folder)
    );
    assert.equal(ro.cwd, folder);
    assert.equal(ro.isGit, false);
    await assert.rejects(
      manager.prepare(job('j_plain2'), project(folder)),
      PermanentJobError
    );
  });

  it('picks another job branch when a `vespiary` branch blocks the default one', async t => {
    const { source, manager } = await setup(t);
    git(source, ['branch', 'vespiary']);
    const workspace = await manager.prepare(job('j_branch1'), project(source));
    assert.equal(workspace.branch, 'vespiary-j_branch1');
    await assert.rejects(
      manager.prepare(
        job('j_branch2', { branch: 'vespiary/mine' }),
        project(source)
      ),
      PermanentJobError
    );
  });

  it('refuses a remote topic alias to main without advancing main', async t => {
    const { source, manager } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(bare, ['symbolic-ref', 'refs/heads/topic', 'refs/heads/main']);
    git(source, ['remote', 'add', 'origin', bare]);
    const old = git(bare, ['rev-parse', 'main']);
    const task = job('j_alias', { branch: 'topic', title: 'work' });
    const workspace = await manager.prepare(task, project(source));
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const result = await manager.finalize({
      workspace,
      job: task,
      branchRules: [],
      push: true,
      gitUser: { name: 'Bot', email: null },
      signing: null,
      pushEnv: gitEnv(process.env),
    });
    assert.equal(result.pushed, false);
    assert.match(result.error ?? '', /symbolic/);
    assert.equal(git(bare, ['rev-parse', 'main']), old);
  });

  it('leases a missing destination against an alias created after inspection', async t => {
    const { source, manager, deps } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(source, ['remote', 'add', 'origin', bare]);
    const old = git(bare, ['rev-parse', 'main']);
    const task = job('j_race', { branch: 'topic', title: 'work' });
    const workspace = await manager.prepare(task, project(source));
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const context = createWorkspaceContext(deps);
    const { run } = context;
    context.run = async (args, options) => {
      if (args[0] === 'push') {
        git(bare, ['symbolic-ref', 'refs/heads/topic', 'refs/heads/main']);
      }
      return run(args, options);
    };
    const result = await finalizeWorkspace(context, {
      workspace,
      job: task,
      branchRules: [],
      push: true,
      gitUser: { name: 'Bot', email: null },
      signing: null,
      pushEnv: deps.env,
    });
    assert.equal(result.pushed, false);
    assert.match(result.error ?? '', /stale info/);
    assert.equal(git(bare, ['rev-parse', 'main']), old);
  });

  it('rechecks protected branches and the live remote default before pushing', async t => {
    const { source, manager } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['branch', 'trunk']);
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    git(source, ['remote', 'add', 'origin', bare]);
    const task = job('j_push', { branch: 'trunk', title: 'work' });
    const workspace = await manager.prepare(task, project(source));
    const old = git(bare, ['rev-parse', 'trunk']);
    await writeFile(join(workspace.cwd, 'new'), 'work');
    for (const [branch, branchRules] of /** @type {[string,string[]][]} */ ([
      ['trunk', []],
      ['main', []],
      ['prod', ['prod']],
      ['release/1', []],
    ])) {
      const result = await manager.finalize({
        workspace: { ...workspace, branch },
        job: task,
        branchRules,
        push: true,
        gitUser: { name: 'Bot', email: null },
        signing: null,
        pushEnv: gitEnv(process.env),
      });
      assert.equal(result.pushed, false);
      assert.match(result.error ?? '', /protected/);
    }
    assert.equal(git(bare, ['rev-parse', 'trunk']), old);
  });
});
