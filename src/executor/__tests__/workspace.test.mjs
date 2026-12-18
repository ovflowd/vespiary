import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { buildGrant } from '#git/grant.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { PermanentJobError } from '../errors.mjs';
import { finalizeWorkspace } from '../finalize.mjs';
import { gitConfigEnv, gitEnv } from '../git.mjs';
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

it('uses legacy credentials for clone and fetch but keeps origin clean', async t => {
  await using test = await createTestServices();
  const { source, deps } = await setup(t);
  const url = 'https://host.invalid/repo.git';
  const legacy = await test.services.projects.create({
    name: 'legacy',
    sourceKind: 'git',
    source: url,
  });
  const stored = 'https://user:token@host.invalid/repo.git';
  await test.store.run('UPDATE projects SET source = ? WHERE id = ?', [
    stored,
    legacy.id,
  ]);
  const grant = await buildGrant(
    {
      services: test.services,
      host: { fetch, now: Date.now },
      log: { warn() {} },
    },
    { jobId: 'j_test', projectId: legacy.id, purpose: 'job', mode: 'rw' }
  );
  const transport = await prepareTransport(deps.paths.home, grant.transport);
  // Only serve the local repository when Git supplied the stored login.
  await writeFile(
    join(deps.paths.home, 'git-remote-https'),
    `#!/bin/sh
test "$2" = "$EXPECTED" || exit 1
read -r command
echo connect
echo
read -r command
echo
exec git -c uploadpack.allowFilter=true -c uploadpack.allowAnySHA1InWant=true upload-pack "$REPO"
`,
    { mode: 0o700 }
  );
  const manager = createWorkspaceManager({
    ...deps,
    env: {
      ...deps.env,
      GIT_EXEC_PATH: deps.paths.home,
      EXPECTED: stored,
      REPO: source,
    },
  });
  const current = await test.services.projects.get(legacy.id);
  assert.doesNotMatch(JSON.stringify(current), /user:token/);
  const repo = deps.paths.repo(current.name);
  await manager.prepare(job('j_first'), current, transport.env);
  assert.equal(git(repo, ['remote', 'get-url', 'origin']), url);
  await writeFile(join(source, 'README.md'), 'updated');
  git(source, ['commit', '-am', 'next']);
  await manager.prepare(job('j_next', { mode: 'ro' }), current, transport.env);
  assert.equal(
    git(repo, ['rev-parse', 'origin/main']),
    git(source, ['rev-parse', 'HEAD'])
  );
  assert.equal(git(repo, ['remote', 'get-url', 'origin']), url);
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

  it('overrides inherited protocol v0 and refuses a remote alias without advancing main', async t => {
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
      pushEnv: {
        ...gitEnv(process.env),
        ...gitConfigEnv([['protocol.version', '0']]),
      },
    });
    assert.equal(result.pushed, false);
    assert.match(result.error ?? '', /symbolic remote branch/);
    assert.equal(git(bare, ['rev-parse', 'main']), old);
  });

  it('rejects downgrade and a hidden alias even with a forged job receipt', async t => {
    const { source, manager, deps } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(source, ['remote', 'add', 'origin', bare]);
    const old = git(bare, ['rev-parse', 'main']);
    git(bare, ['symbolic-ref', 'refs/heads/topic', 'refs/heads/main']);
    const task = job('j_hidden', { branch: 'topic', title: 'work' });
    const workspace = await manager.prepare(task, project(source));
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const context = createWorkspaceContext(deps);
    const { probe } = context;
    let downgrade = true;
    context.probe = async (args, options) => {
      if (!args.includes('ls-remote')) {
        return probe(args, options);
      }
      if (downgrade) {
        return probe(['-c', 'protocol.version=0', ...args.slice(2)], options);
      }
      const refs = await probe(args, options);
      return (
        refs?.replace('ref: refs/heads/main\trefs/heads/topic\n', '') ?? null
      );
    };
    const finalize = () =>
      finalizeWorkspace(context, {
        workspace,
        job: task,
        branchRules: [],
        push: true,
        gitUser: { name: 'Bot', email: null },
        signing: null,
        pushEnv: deps.env,
      });
    const downgraded = await finalize();
    assert.match(downgraded.error ?? '', /Enable Git protocol v2/);
    downgrade = false;
    const dir = deps.paths.job(task.id).dir;
    await mkdir(dir, { recursive: true });
    const hash = createHash('sha256').update(bare).digest('hex');
    await writeFile(
      join(dir, 'created-branch'),
      `${hash} refs/heads/topic ${old.trim()}`
    );
    const hidden = await finalize();
    assert.match(hidden.error ?? '', /shares a protected branch commit/);
    assert.equal(git(bare, ['rev-parse', 'main']), old);
  });

  it('allows the creating job to retry when a protected branch now shares its tip', async t => {
    const { source, manager, deps } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(source, ['remote', 'add', 'origin', bare]);
    const task = job('j_retry', { branch: 'topic', title: 'work' });
    const workspace = await manager.prepare(task, project(source));
    const input = {
      workspace,
      job: task,
      branchRules: ['stable/*'],
      push: true,
      gitUser: { name: 'Bot', email: null },
      signing: null,
      pushEnv: deps.env,
    };
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const first = await manager.finalize(input);
    assert.equal(first.pushed, true, first.error ?? '');
    git(bare, ['branch', 'Stable/1', 'topic']);
    await writeFile(join(workspace.cwd, 'new'), 'more');
    const other = await manager.finalize({
      ...input,
      job: { ...task, id: 'j_other' },
    });
    assert.match(other.error ?? '', /shares a protected branch commit/);
    const retry = await manager.finalize(input);
    assert.equal(retry.pushed, true, retry.error ?? '');
    assert.equal(git(bare, ['rev-parse', 'Stable/1']).trim(), first.commit);
    assert.equal(git(bare, ['rev-parse', 'topic']).trim(), retry.commit);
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
      if (args.includes('push')) {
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
