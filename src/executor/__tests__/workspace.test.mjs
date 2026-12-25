import assert from 'node:assert/strict';
import {
  chmod,
  stat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { useTestJail } from '#test/git-jail.mjs';
import { useFixtureUmask } from '#test/host.mjs';
import { createTestServices } from '#test/services.mjs';

import { integrateBase } from '../base-freshness.mjs';
import { PermanentJobError } from '../errors.mjs';
import { finalizeWorkspace } from '../finalize.mjs';
import { dropJail } from '../git-jail/index.mjs';
import { gitConfigEnv, gitEnv } from '../git.mjs';
import { clearScratch } from '../job-files.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */

/**
 * @param {TestContext} t
 * @param {boolean} [isolated] - Run Git in the test jail
 */
async function setup(t, isolated = false) {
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
  if (isolated) {
    await useTestJail(deps.paths);
    t.after(() => dropJail(deps.paths));
  }
  const manager = createWorkspaceManager({ ...deps, isolated });
  /** @param {Job} task - Job with a repository recorded before execution */
  const preparePush = async task => {
    const target = project(source);
    const workspace = await manager.prepare(task, target);
    workspace.repositoryIdentity = await repositoryIdentity(target, {
      cwd: workspace.root,
      env: deps.env,
    });
    return workspace;
  };
  return { source, manager, deps, preparePush };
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
  it('pins a detached review even when the branch moves and rejects a missing commit', async t => {
    const { source, manager } = await setup(t);
    const reviewBase = git(source, ['rev-parse', 'HEAD']);
    await writeFile(join(source, 'README.md'), 'changed');
    git(source, ['commit', '-am', 'reviewed']);
    const reviewCommit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['commit', '--allow-empty', '-m', 'later']);
    const review = job('j_review', {
      kind: 'review',
      mode: 'ro',
      parentId: 'j_work',
      baseRef: 'main',
      metadata: { reviewCommit, reviewBase },
    });
    const tree = await manager.prepare(review, project(source));
    assert.deepEqual(tree.reviewFiles, ['README.md']);
    assert.equal(git(tree.cwd, ['rev-parse', 'HEAD']), reviewCommit);
    assert.equal(git(tree.cwd, ['branch', '--show-current']), '');
    await writeFile(join(tree.cwd, 'README.md'), 'previous attempt');
    await assert.rejects(
      manager.prepare(review, project(source)),
      /tracked changes/
    );
    git(tree.cwd, ['commit', '-am', 'drift']);
    await assert.rejects(
      manager.prepare(review, project(source)),
      /expected detached/
    );
    await assert.rejects(
      manager.prepare(
        {
          ...review,
          id: 'j_missing',
          metadata: { reviewCommit: 'f'.repeat(40) },
        },
        project(source)
      ),
      /unavailable/
    );
  });

  it('starts a review without a recorded commit from its base ref', async t => {
    const { source, manager } = await setup(t);
    const head = git(source, ['rev-parse', 'HEAD']);
    /** @type {[string, Record<string, unknown>][]} */
    const reviews = [
      ['j_legacy', {}],
      ['j_nocommit', { reviewCommit: null }],
    ];
    for (const [id, metadata] of reviews) {
      const tree = await manager.prepare(
        job(id, {
          kind: 'review',
          mode: 'ro',
          parentId: 'j_work',
          baseRef: 'main',
          metadata,
        }),
        project(source)
      );
      assert.equal(git(tree.cwd, ['rev-parse', 'HEAD']), head);
    }
  });

  it('reports unsaved edits on detached HEAD without committing them', async t => {
    const { source, manager } = await setup(t);
    const review = job('j_detached', { mode: 'ro', kind: 'review' });
    const workspace = await manager.prepare(review, project(source));
    const finalize = () =>
      manager.finalize({
        workspace,
        job: review,
        push: true,
        gitUser: { name: 'test', email: null },
        signing: null,
        pushEnv: {},
      });
    const clean = await finalize();
    assert.equal(clean.error, null);
    await writeFile(join(workspace.cwd, 'edit'), 'unsaved');
    const result = await finalize();
    assert.match(result.error ?? '', /Detached HEAD.*uncommitted changes/);
    assert.equal(result.committed, false);
    assert.equal(result.pushed, false);
    assert.equal(git(workspace.cwd, ['status', '--porcelain']), '?? edit');
  });

  it('ignores a merged stale local ref and rejects divergent source tips', async t => {
    const { source, manager } = await setup(t);
    const remote = {
      ...project(source),
      sourceKind: /** @type {const} */ ('git'),
      source: `file://${source}`,
    };
    const clone = await manager.prepare(job('j_first'), remote);
    git(clone.cwd, ['branch', 'feature']);
    git(source, ['branch', 'base']);
    git(source, ['commit', '--allow-empty', '-m', 'unmerged']);
    git(source, ['branch', 'feature']);
    const fixCommit = git(source, ['rev-parse', 'HEAD']);
    const fix = job('j_fix', {
      baseRef: 'base',
      metadata: { fixOf: 'j_first', fixBranch: 'feature', fixCommit },
    });
    const tree = await manager.prepare(fix, remote);
    assert.equal(git(tree.cwd, ['rev-parse', 'HEAD']), fixCommit);
    const retry = await manager.prepare(
      { ...fix, branch: tree.branch, attempts: 1 },
      remote
    );
    assert.equal(retry.created, false);
    await assert.rejects(
      manager.prepare({ ...fix, branch: 'other' }, remote),
      /cannot verify/
    );
    git(clone.cwd, ['commit', '--allow-empty', '-m', 'diverged']);
    git(clone.cwd, ['branch', '-f', 'feature', 'HEAD']);
    await assert.rejects(
      manager.prepare({ ...fix, id: 'j_diverged' }, remote),
      /divergent/
    );
  });

  it('refuses occupied fix destinations including checked out branches', async t => {
    const { source, manager } = await setup(t);
    git(source, ['branch', 'feature']);
    git(source, ['branch', 'occupied']);
    for (const branch of ['occupied', 'main']) {
      const fix = job('j_fix', {
        branch,
        metadata: { fixOf: 'j_work', fixBranch: 'feature' },
      });
      await assert.rejects(manager.prepare(fix, project(source)), /occupied/);
    }
  });

  it('forks retained work and uses main once it includes the work', async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    const original = await manager.prepare(job('j_work'), repo);
    git(original.cwd, ['commit', '--allow-empty', '-m', 'work']);
    const tip = git(original.cwd, ['rev-parse', 'HEAD']);
    const fix = await manager.prepare(
      job('j_fix', { branch: original.branch }),
      repo
    );
    assert.equal(fix.branch, 'vespiary/j_fix');
    assert.equal(git(fix.cwd, ['rev-parse', 'HEAD']), tip);
    assert.equal(
      git(original.cwd, ['branch', '--show-current']),
      original.branch
    );

    git(source, ['merge', '--ff-only', tip]);
    git(source, ['commit', '--allow-empty', '-m', 'later']);
    const later = await manager.prepare(
      job('j_later', {
        metadata: { fixOf: 'j_work', fixBranch: original.branch },
      }),
      repo
    );
    assert.equal(later.branch, 'vespiary/j_later');
    assert.equal(
      git(later.cwd, ['rev-parse', 'HEAD']),
      git(source, ['rev-parse', 'main'])
    );
  });

  it('continues a remote branch on a node without the original worktree', async t => {
    const { source, manager } = await setup(t);
    git(source, ['commit', '--allow-empty', '-m', 'work']);
    git(source, ['branch', 'feature']);
    git(source, ['branch', 'base', 'HEAD~1']);
    const fix = await manager.prepare(
      job('j_remote', {
        baseRef: 'base',
        metadata: { fixOf: 'j_work', fixBranch: 'feature' },
      }),
      { ...project(source), sourceKind: 'git', source: `file://${source}` }
    );
    assert.equal(fix.branch, 'vespiary/j_remote');
    assert.equal(
      git(fix.cwd, ['rev-parse', 'HEAD']),
      git(source, ['rev-parse', 'feature'])
    );
  });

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
    const started = Promise.withResolvers();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const first = manager.prepare(
      job('j_lock1', { mode: 'ro' }),
      project(source),
      {},
      async () => {
        order.push('first before');
        started.resolve(undefined);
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

    await started.promise;
    assert.deepEqual(order, ['first before']);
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
    const { source, manager, preparePush } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(bare, [
      'symbolic-ref',
      'refs/heads/vespiary/j_alias',
      'refs/heads/main',
    ]);
    git(source, ['remote', 'add', 'origin', bare]);
    const old = git(bare, ['rev-parse', 'main']);
    const task = job('j_alias', { branch: 'vespiary/j_alias', title: 'work' });
    const workspace = await preparePush(task);
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const result = await manager.finalize({
      workspace,
      job: task,
      project: project(source),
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

  it('fails closed on downgrade or an undisclosed alias at a protected tip', async t => {
    const { source, deps, preparePush } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(source, ['remote', 'add', 'origin', bare]);
    const old = git(bare, ['rev-parse', 'main']);
    git(bare, [
      'symbolic-ref',
      'refs/heads/vespiary/j_hidden',
      'refs/heads/main',
    ]);
    const task = job('j_hidden', {
      branch: 'vespiary/j_hidden',
      title: 'work',
    });
    const workspace = await preparePush(task);
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const context = createWorkspaceContext(deps);
    const { run } = context;
    let downgrade = true;
    context.run = async (args, options) => {
      if (!args.includes('ls-remote')) {
        return run(args, options);
      }
      if (downgrade) {
        return run(['-c', 'protocol.version=0', ...args.slice(2)], options);
      }
      const refs = await run(args, options);
      return refs.replace(
        'ref: refs/heads/main\trefs/heads/vespiary/j_hidden\n',
        ''
      );
    };
    const finalize = () =>
      finalizeWorkspace(context, {
        workspace,
        job: task,
        project: project(source),
        branchRules: [],
        push: true,
        gitUser: { name: 'Bot', email: null },
        signing: null,
        pushEnv: deps.env,
      });
    const downgraded = await finalize();
    assert.match(downgraded.error ?? '', /Enable Git protocol v2/);
    downgrade = false;
    const hidden = await finalize();
    assert.match(hidden.error ?? '', /shares a protected branch commit/);
    assert.equal(git(bare, ['rev-parse', 'main']), old);
  });

  for (const scenario of [
    'unavailable',
    'missing',
    'wrong tip',
    'symbolic',
    'moved base',
    'origin/foo',
    'foo',
  ]) {
    it(`fails closed on a bad creation advertisement: ${scenario}`, async t => {
      const { source, deps, preparePush } = await setup(t);
      const bare = join(source, 'origin.git');
      git(source, ['clone', '--bare', '--quiet', source, bare]);
      git(source, ['remote', 'add', 'origin', bare]);
      const task = job('j_verify', {
        branch: 'vespiary/j_verify',
        title: 'work',
      });
      const workspace = await preparePush(task);
      await writeFile(join(workspace.cwd, 'new'), 'work');
      const context = createWorkspaceContext(deps);
      const { run } = context;
      let reads = 0;
      context.run = async (args, options) => {
        const refs = await run(args, options);
        if (!args.includes('ls-remote') || ++reads === 1) {
          return refs;
        }
        const topic = git(bare, ['rev-parse', 'vespiary/j_verify']);
        const main = git(bare, ['rev-parse', 'main']);
        switch (scenario) {
          case 'missing':
            return refs.replace(`${topic}\trefs/heads/vespiary/j_verify`, '');
          case 'wrong tip':
            return refs.replace(topic, main);
          case 'symbolic':
            return `${refs}\nref: refs/heads/other\trefs/heads/vespiary/j_verify\n`;
          case 'origin/foo':
          case 'foo':
            return `${refs}\n${topic}\trefs/heads/${scenario}\n`;
          case 'moved base':
            return refs.replace(
              `${main}\trefs/heads/main`,
              `${topic}\trefs/heads/main`
            );
          default:
            throw new Error('unavailable');
        }
      };
      const result = await finalizeWorkspace(context, {
        workspace,
        job: task,
        project: project(source),
        branchRules: ['origin/foo'],
        push: true,
        gitUser: { name: 'Bot', email: null },
        signing: null,
        pushEnv: deps.env,
      });
      assert.equal(result.pushed, false);
      assert.equal(result.securityAlert, true);
      if (scenario === 'origin/foo' || scenario === 'foo') {
        assert.ok(
          result.error?.includes(
            `protected refs changed: refs/heads/${scenario}`
          )
        );
        return;
      }
      assert.match(
        result.error ?? '',
        scenario === 'moved base' ? /protected refs changed/ : /cannot verify/
      );
    });
  }

  it('blocks even the creating job on retry when a protected branch now shares its tip', async t => {
    const { source, manager, deps, preparePush } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(source, ['remote', 'add', 'origin', bare]);
    const task = job('j_retry', { branch: 'vespiary/j_retry', title: 'work' });
    const workspace = await preparePush(task);
    const input = {
      workspace,
      job: task,
      project: project(source),
      branchRules: ['stable/*'],
      push: true,
      gitUser: { name: 'Bot', email: null },
      signing: null,
      pushEnv: deps.env,
    };
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const first = await manager.finalize(input);
    assert.equal(first.pushed, true, first.error ?? '');
    git(bare, ['branch', 'Stable/1', 'vespiary/j_retry']);
    await writeFile(join(workspace.cwd, 'new'), 'more');
    const other = await manager.finalize({
      ...input,
      job: { ...task, id: 'j_other' },
    });
    assert.match(other.error ?? '', /non-job branch/);
    const retry = await manager.finalize(input);
    assert.match(retry.error ?? '', /shares a protected branch commit/);
    assert.equal(git(bare, ['rev-parse', 'Stable/1']).trim(), first.commit);
    assert.equal(
      git(bare, ['rev-parse', 'vespiary/j_retry']).trim(),
      first.commit
    );
  });

  it('leases a missing destination against an alias created after inspection', async t => {
    const { source, deps, preparePush } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(source, ['remote', 'add', 'origin', bare]);
    const old = git(bare, ['rev-parse', 'main']);
    const task = job('j_race', { branch: 'vespiary/j_race', title: 'work' });
    const workspace = await preparePush(task);
    await writeFile(join(workspace.cwd, 'new'), 'work');
    const context = createWorkspaceContext(deps);
    const { run } = context;
    context.run = async (args, options) => {
      if (args.includes('push')) {
        git(bare, [
          'symbolic-ref',
          'refs/heads/vespiary/j_race',
          'refs/heads/main',
        ]);
      }
      return run(args, options);
    };
    const result = await finalizeWorkspace(context, {
      workspace,
      job: task,
      project: project(source),
      branchRules: [],
      push: true,
      gitUser: { name: 'Bot', email: null },
      signing: null,
      pushEnv: deps.env,
    });
    assert.equal(result.pushed, false);
    assert.match(result.error ?? '', /git transport failed: rejected/);
    assert.equal(git(bare, ['rev-parse', 'main']), old);
  });

  it('rechecks protected branches and the live remote default before pushing', async t => {
    const { source, manager, preparePush } = await setup(t);
    const bare = join(source, 'origin.git');
    git(source, ['branch', 'trunk']);
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    git(source, ['remote', 'add', 'origin', bare]);
    const task = job('j_push', { branch: 'trunk', title: 'work' });
    const workspace = await preparePush(task);
    const old = git(bare, ['rev-parse', 'trunk']);
    await writeFile(join(workspace.cwd, 'new'), 'work');
    for (const [branch, branchRules] of /** @type {[string,string[]][]} */ ([
      ['trunk', []],
      ['main', []],
      ['prod', ['prod']],
      ['STABLE', ['stable']],
      ['Trunk', []],
      ['release/1', []],
    ])) {
      const result = await manager.finalize({
        workspace: { ...workspace, branch },
        job: task,
        project: project(source),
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

it('rejects default, protected and diverged job destinations', async t => {
  const { source } = await setup(t);
  const local = await createSourceRepo();
  t.after(() => rm(local, { recursive: true, force: true }));
  git(local, ['remote', 'add', 'origin', source]);
  git(source, ['commit', '--allow-empty', '-m', 'remote only']);
  git(source, ['branch', 'vespiary/j_existing']);
  const options = { cwd: local, env: gitEnv(process.env) };
  const target = project(local);
  const identity = await repositoryIdentity(target, options);
  assert.ok(identity);
  const input = {
    project: target,
    identity,
    options,
    env: options.env,
    id: 'j_existing',
    commit: git(local, ['rev-parse', 'HEAD']),
  };
  for (const branch of [
    'main',
    'release',
    'vespiary/another',
    'vespiary/j_existing',
  ]) {
    await assert.rejects(publish({ ...input, branch }), /push refused/);
  }
  git(source, ['symbolic-ref', 'HEAD', 'refs/heads/vespiary/j_existing']);
  await assert.rejects(
    publish({ ...input, branch: 'vespiary/j_existing' }),
    /default/
  );
});

it('binds a job to one repository even when the project and clone both change', async t => {
  const { source } = await setup(t);
  const local = await createSourceRepo();
  t.after(() => rm(local, { recursive: true, force: true }));
  git(local, ['remote', 'add', 'origin', source]);
  const options = { cwd: local, env: gitEnv(process.env) };
  /** @type {Project} */
  const original = { ...project(source), sourceKind: 'git' };
  const identity = await repositoryIdentity(original, options);
  assert.ok(identity);
  git(local, ['remote', 'set-url', 'origin', local]);
  const input = {
    project: { ...original, source: local },
    identity,
    options,
    env: options.env,
    id: 'j_demo',
    branch: 'vespiary/j_demo',
    commit: git(local, ['rev-parse', 'HEAD']),
  };
  await assert.rejects(publish(input), /changed/);
  await assert.rejects(publish({ ...input, identity: null }), /missing/);
  const path = project(local);
  const before = await repositoryIdentity(path, options);
  git(local, ['remote', 'set-url', '--add', '--push', 'origin', local]);
  git(local, ['remote', 'set-url', '--add', '--push', 'origin', source]);
  await assert.rejects(
    publish({ ...input, project: path, identity: before }),
    /ambiguous/
  );
});

it('works in one repository, whatever top the settings of a folder name', async t => {
  const { source, manager } = await setup(t);
  const other = await createSourceRepo();
  t.after(() => rm(other, { recursive: true, force: true }));
  git(source, ['config', 'core.worktree', other]);
  const { repoDir, commonDir, gitDir } = await manager.prepare(
    job('j_top'),
    project(source)
  );
  assert.equal(commonDir, join(String(repoDir), '.git'));
  assert.equal(gitDir, join(commonDir, 'worktrees/j_top'));
});

it('leases a queued review after main advances without changing the reviewed diff', async t => {
  const { source, manager } = await setup(t);
  await using test = await createTestServices();
  const { projects, queue } = test.services;
  const repo = await projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const by = { by: 'test' };
  const work = await queue.enqueue(
    { project: repo.id, title: 'Edit', prompt: 'Change', branch: 'topic' },
    by
  );
  const author = await queue.lease({ nodeId: 'node' });
  assert.ok(author);
  const tree = await manager.prepare(author, repo);
  await writeFile(join(tree.cwd, 'README.md'), 'work');
  git(tree.cwd, ['commit', '-am', 'work']);
  const commit = git(tree.cwd, ['rev-parse', 'HEAD']);
  await queue.complete(work.id, author.leaseToken, {
    metadata: { commit, baseCommit: tree.baseCommit },
  });
  const queued = await queue.enqueue(
    {
      project: repo.id,
      title: 'Review',
      prompt: 'Inspect',
      kind: 'review',
      parentId: work.id,
    },
    by
  );
  await writeFile(join(source, 'other'), 'unrelated');
  git(source, ['add', 'other']);
  git(source, ['commit', '-m', 'advance main']);
  const review = await queue.lease({ nodeId: 'node' });
  assert.equal(review?.id, queued.id);
  assert.ok(review);
  const workspace = await manager.prepare(review, repo);
  assert.equal(git(workspace.cwd, ['rev-parse', 'HEAD']), commit);
  assert.equal(git(workspace.cwd, ['status', '--porcelain']), '');
  assert.deepEqual(workspace.reviewFiles, ['README.md']);
});

for (const reviewBaseRef of ['maintenance', null]) {
  it(`checks pinned conflicts against ${reviewBaseRef ?? 'default HEAD'}`, async t => {
    const { source, manager } = await setup(t);
    const original = await manager.prepare(job('j_work'), project(source));
    await writeFile(join(original.cwd, 'README.md'), 'work');
    git(original.cwd, ['commit', '-am', 'work']);
    const reviewCommit = git(original.cwd, ['rev-parse', 'HEAD']);
    git(source, ['commit', '--allow-empty', '-m', 'advance maintenance']);
    git(source, ['branch', 'maintenance']);
    await writeFile(join(source, 'README.md'), 'target');
    git(source, ['commit', '-am', 'advance main']);
    const review = job('j_target', {
      kind: 'review',
      mode: 'ro',
      parentId: 'j_work',
      baseRef: reviewCommit,
      metadata: { reviewCommit, reviewBaseRef },
    });
    const preparing = manager.prepare(review, project(source));
    if (reviewBaseRef === null) {
      await assert.rejects(
        preparing,
        /blocked: stale base.*Resolve merge conflicts/
      );
    } else {
      const workspace = await preparing;
      assert.equal(workspace.baseCommit, reviewCommit);
      assert.deepEqual(workspace.reviewFiles, ['README.md']);
      assert.ok(workspace.baseUpdate?.includes(String(original.baseCommit)));
    }
  });
}

/** @param {string} dir - Checkout
 * @param {Record<string,string>} files - Content by path */
const commit = async (dir, files) => {
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(dir, path), text);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'edit']);
  return git(dir, ['rev-parse', 'HEAD']);
};

for (const conflict of [false, true]) {
  it(`reviews only a fix's own changes after it took in the target (conflict ${conflict})`, async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    const start = git(source, ['rev-parse', 'HEAD']);
    const { root } = await manager.prepare(job('j_work'), repo);
    const reviewed = await commit(root, { feature: 'work\n' });
    const target = await commit(source, {
      upstream: 'main\n',
      ...(conflict && { feature: 'main\n' }),
    });
    git(root, ['merge', '--no-commit', '-X', 'ours', target]);
    const head = await commit(root, { feature: 'fixed\n' });

    /** @param {string} reviewBase - Start of the review
     * @param {string} id - Review */
    const check = (reviewBase, id) =>
      manager.prepare(
        job(id, {
          kind: 'review',
          mode: 'ro',
          parentId: 'j_work',
          baseRef: head,
          metadata: { reviewCommit: head, reviewBase, reviewBaseRef: 'main' },
        }),
        repo
      );
    const verify = await check(reviewed, 'j_verify');
    assert.deepEqual(verify.reviewFiles, ['feature']);
    const [, from] =
      /Use (\w+) as the base of the diff, not (\w+)\./.exec(
        verify.baseUpdate ?? ''
      ) ?? [];
    const diff = git(verify.root, ['diff', from, head]);
    assert.match(diff, /^\+fixed$/m);
    assert.doesNotMatch(diff, /upstream/);
    const whole = await check(start, 'j_whole');
    assert.deepEqual(whole.reviewFiles, ['feature']);

    await commit(source, { later: 'main\n' });
    const behind = await check(reviewed, 'j_behind');
    assert.deepEqual(behind.reviewFiles, ['feature']);
    assert.ok(
      behind.baseUpdate?.startsWith(`The work was checked on ${target}.`)
    );
  });
}

it('reviews the whole work when a fix only took in the target, and work that landed', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const start = git(source, ['rev-parse', 'HEAD']);
  const { root } = await manager.prepare(job('j_work'), repo);
  const reviewed = await commit(root, { feature: 'work\n' });
  const target = await commit(source, { upstream: 'main\n' });
  git(root, ['merge', '--no-edit', target]);
  const head = git(root, ['rev-parse', 'HEAD']);
  /** @param {string} id - Review
   * @param {string} reviewBase - Start of the review */
  const check = (id, reviewBase) =>
    manager.prepare(
      job(id, {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_work',
        baseRef: head,
        metadata: { reviewCommit: head, reviewBase, reviewBaseRef: 'main' },
      }),
      repo
    );
  const disputed = await check('j_disputed', reviewed);
  assert.deepEqual(disputed.reviewFiles, ['feature']);
  assert.ok(disputed.baseUpdate?.startsWith(`Use ${target} as the base`));

  git(source, ['merge', '--ff-only', head]);
  const landed = await check('j_landed', start);
  assert.deepEqual(landed.reviewFiles, ['feature', 'upstream']);
  assert.equal(landed.baseUpdate, undefined);
});

it('names the newest target an agent merged itself as the base of its work', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const task = job('j_merged', { metadata: {} });
  const root0 = git(source, ['rev-parse', 'HEAD']);
  git(source, ['commit', '--allow-empty', '-m', 'dropped later']);
  const workspace = await manager.prepare(task, repo);
  const start = workspace.baseCommit;
  const { root } = workspace;
  git(source, ['commit', '--allow-empty', '-m', 'first']);
  const merged = git(source, ['rev-parse', 'HEAD']);
  await writeFile(join(root, 'new'), 'work\n');
  const before = await manager.compareTarget(workspace, task, merged);
  assert.deepEqual(before, { tested: start, conflicts: [] });
  assert.equal(git(root, ['rev-parse', 'HEAD']), start);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'work']);
  git(root, ['merge', '--no-edit', merged]);
  git(source, ['commit', '--allow-empty', '-m', 'second']);
  const target = git(source, ['rev-parse', 'HEAD']);
  const after = await manager.compareTarget(workspace, task, target);
  assert.deepEqual(after, { tested: merged, conflicts: [] });

  git(source, ['reset', '--hard', root0]);
  git(source, ['commit', '--allow-empty', '-m', 'rewritten']);
  const rewritten = git(source, ['rev-parse', 'HEAD']);
  const kept = await manager.compareTarget(workspace, task, rewritten);
  assert.deepEqual(kept, { tested: start, conflicts: [] });
});

for (const conflict of [false, true]) {
  it(`excludes inherited production changes from test-only repairs (conflict ${conflict})`, async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    const original = await manager.prepare(job('j_work'), repo);
    await writeFile(join(original.cwd, 'save.test.mjs'), 'work\n');
    git(original.cwd, ['add', '.']);
    git(original.cwd, ['commit', '-m', 'work']);
    const fixCommit = git(original.cwd, ['rev-parse', 'HEAD']);
    await writeFile(join(source, 'production.mjs'), 'base\n');
    if (conflict) {
      await writeFile(join(source, 'save.test.mjs'), 'base\n');
    }
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'base']);
    const fix = job('j_fix', {
      title: 'repair',
      metadata: { fixOf: 'j_work', fixBranch: original.branch, fixCommit },
    });
    const workspace = await manager.prepare(fix, repo);
    assert.ok(workspace.integratedTree);
    await writeFile(join(workspace.cwd, 'save.test.mjs'), 'resolution\n');
    git(workspace.cwd, ['add', 'save.test.mjs']);
    const result = await manager.finalize({
      workspace,
      job: fix,
      push: false,
      gitUser: { name: 'test', email: null },
      signing: null,
      pushEnv: {},
    });
    assert.equal(result.error, null);
    assert.equal(result.testsOnlyFix, true);
  });
}

for (const pending of [false, true]) {
  it(`recovers retained edits with an older pending merge ${pending}`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_restart', { title: 'resume', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'README.md'), 'job\n');
    if (pending) {
      git(root, ['commit', '-am', 'job']);
      await writeFile(join(source, 'README.md'), 'old main\n');
      git(source, ['commit', '-am', 'old base']);
      await manager.prepare(task, repo);
      assert.ok(git(root, ['ls-files', '-u']));
      await writeFile(join(root, 'README.md'), 'resolution\n');
    }
    await writeFile(join(root, 'new'), 'untracked\n');
    await writeFile(join(source, pending ? 'later' : 'README.md'), 'main\n');
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'move']);
    const tip = git(source, ['rev-parse', 'HEAD']);
    const workspace = await manager.prepare(task, repo);
    const check = () => manager.refreshBase?.(workspace, task, repo, {});
    if (!pending) {
      await assert.rejects(async () => check(), /conflict marker/);
      const refused = await manager.finalize({
        workspace,
        job: task,
        push: false,
        gitUser: { name: 'Test', email: null },
        signing: null,
        pushEnv: {},
      });
      assert.match(refused.error ?? '', /conflict marker/);
      assert.equal(refused.committed, false);
      await writeFile(join(root, 'README.md'), 'resolution\n');
    }
    const stale = await check();
    assert.equal(stale, null);
    const result = await manager.finalize({
      workspace,
      job: task,
      push: false,
      gitUser: { name: 'Test', email: null },
      signing: null,
      pushEnv: {},
    });
    assert.equal(result.error, null);
    git(root, ['merge-base', '--is-ancestor', tip, 'HEAD']);
    assert.equal(git(root, ['show', 'HEAD:new']), 'untracked');
    assert.equal(git(root, ['show', 'HEAD:README.md']), 'resolution');
  });
}

it('retains staged, working and untracked versions if checkout fails', async t => {
  const { source, manager, deps } = await setup(t);
  const task = job('j_interrupt');
  const workspace = await manager.prepare(task, project(source));
  const { root } = workspace;
  await writeFile(join(root, 'README.md'), 'staged');
  git(root, ['add', 'README.md']);
  const index = git(root, ['write-tree']);
  await writeFile(join(root, 'README.md'), 'working');
  await writeFile(join(root, 'new'), 'draft');
  git(source, ['commit', '--allow-empty', '-m', 'move']);
  const context = createWorkspaceContext(deps);
  const run = context.run;
  context.run = async (args, options) => {
    if (args[0] === 'read-tree') {
      throw new Error('interrupted');
    }
    return run(args, options);
  };
  await assert.rejects(integrateBase(context, workspace, task), /interrupted/);
  const saved = git(root, [
    'for-each-ref',
    '--format=%(objectname)',
    'refs/worktree/vespiary/',
  ]);
  assert.equal(
    git(root, ['show', `refs/worktree/vespiary-index/${index}:README.md`]),
    'staged'
  );
  assert.equal(git(root, ['show', `${saved}:README.md`]), 'working');
  assert.equal(git(root, ['show', `${saved}:new`]), 'draft');
  const retry = await manager.prepare(task, project(source));
  const stale = await manager.refreshBase?.(retry, task, project(source), {});
  assert.equal(stale, null);
});

it('stages an on-disk resolution of an unmerged index at the current base', async t => {
  const { source, manager } = await setup(t);
  const task = job('j_resolved');
  const repo = project(source);
  const { root } = await manager.prepare(task, repo);
  await writeFile(join(root, 'README.md'), 'job\n');
  git(root, ['commit', '-am', 'job']);
  await writeFile(join(source, 'README.md'), 'main\n');
  git(source, ['commit', '-am', 'base']);
  const workspace = await manager.prepare(task, repo);
  await writeFile(join(root, 'README.md'), 'combined\n');
  assert.ok(git(root, ['ls-files', '-u']));
  const stale = await manager.refreshBase?.(workspace, task, repo, {});
  assert.equal(stale, null);
  assert.equal(git(root, ['ls-files', '-u']), '');
  assert.equal(git(root, ['show', ':README.md']), 'combined');
});

const completion = {
  push: false,
  gitUser: { name: 'Test', email: null },
  signing: null,
  pushEnv: {},
};

for (const method of [
  'clean',
  'dirty',
  'keep',
  'rebase',
  'squash',
  'replay-keep',
  'replay-squash',
  'replay-rebase',
]) {
  it(`protects ignored work during base checkout (${method})`, async t => {
    const { source, manager } = await setup(t);
    await writeFile(join(source, '.gitignore'), 'temp\n');
    git(source, ['add', '.gitignore']);
    git(source, ['commit', '-m', 'ignore']);
    const task = job('j_private');
    const repo = project(source);
    const workspace = await manager.prepare(task, repo);
    const { root } = workspace;
    await writeFile(join(root, 'temp'), 'private');
    if (method === 'dirty') {
      await writeFile(join(root, 'draft'), 'draft');
    }
    await writeFile(join(source, 'temp'), 'main');
    git(source, ['add', '-f', 'temp']);
    git(source, ['commit', '-m', 'track']);
    if (method === 'clean' || method === 'dirty') {
      await assert.rejects(manager.prepare(task, repo), /overwrite ignored/);
    } else {
      const result = await manager.finalize({
        ...completion,
        workspace,
        job: job(task.id, {
          createdBy: 'merge-queue',
          metadata: {
            mergeHead: git(source, ['rev-parse', 'HEAD']),
            mergeMethod: method.replace('replay-', ''),
            replayChange: method.startsWith('replay-'),
            reviewedBase: workspace.baseCommit,
            deterministic: true,
          },
        }),
      });
      assert.match(result.error ?? '', /overwrite ignored/);
    }
    const contents = await readFile(join(root, 'temp'), 'utf8');
    assert.equal(contents, 'private');
  });
}

for (const dirty of [false, true, 'local']) {
  it(`accepts Setext headings (dirty ${dirty})`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_heading', { title: 'heading', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    if (dirty) {
      await writeFile(join(root, 'draft'), 'draft');
    }
    await writeFile(
      join(dirty === 'local' ? root : source, 'heading.md'),
      'Heading\n=======\n'
    );
    git(source, ['add', '.']);
    git(source, ['commit', '--allow-empty', '-m', 'heading']);
    const workspace = await manager.prepare(task, repo);
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(git(root, ['show', 'HEAD:heading.md']), 'Heading\n=======');
  });
}

for (const action of ['refresh', 'prepare', 'finalize']) {
  it(`saves staged work alongside unresolved entries during ${action}`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_staged', { title: 'save', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'README.md'), 'job\n');
    git(root, ['commit', '-am', 'job']);
    await writeFile(join(source, 'README.md'), 'main\n');
    git(source, ['commit', '-am', 'main']);
    const workspace = await manager.prepare(task, repo);
    assert.ok(git(root, ['ls-files', '-u']));
    await writeFile(join(root, 'draft'), 'staged');
    git(root, ['add', 'draft']);
    await writeFile(join(root, 'draft'), 'working');
    await writeFile(join(root, 'README.md'), 'resolved\n');
    if (action === 'prepare') {
      git(source, ['commit', '--allow-empty', '-m', 'advance']);
      await manager.prepare(task, repo);
    } else if (action === 'refresh') {
      const stale = await manager.refreshBase?.(workspace, task, repo, {});
      assert.equal(stale, null);
    } else {
      const result = await manager.finalize({
        ...completion,
        workspace,
        job: task,
      });
      assert.equal(result.error, null);
    }
    const saved = git(root, [
      'for-each-ref',
      '--format=%(objectname)',
      'refs/worktree/vespiary-index/',
    ]);
    assert.equal(git(root, ['show', `${saved}:draft`]), 'staged');
    assert.equal(git(root, ['show', ':draft']), 'working');
  });
}

for (const [kind, newline] of [
  ['LF', '\n'],
  ['CRLF', '\r\n'],
  ['large', '\n'],
]) {
  it(`stages resolved text and rejects remaining markers (${kind})`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_text', { title: 'resolve', metadata: {} });
    const repo = project(source);
    const tail =
      kind === 'large'
        ? 'common text for a generated file\n'.repeat(530000)
        : '';
    /** @param {string} line */
    const content = line => `a${newline}${line}${newline}${tail}`;
    await writeFile(join(source, 'README.md'), content('b'));
    git(source, ['commit', '-am', 'original']);
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'README.md'), content('job'));
    await writeFile(join(source, 'README.md'), content('main'));
    git(source, ['commit', '-am', 'main']);
    const workspace = await manager.prepare(task, repo);
    const file = join(root, 'README.md');
    const unresolved = await readFile(file, 'utf8');
    assert.ok(unresolved.includes(`>>>>>>> ${workspace.baseCommit}${newline}`));
    await writeFile(file, content('resolved'));
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    assert.equal(
      git(root, ['rev-parse', ':README.md']),
      git(root, ['hash-object', 'README.md'])
    );
    await writeFile(file, unresolved);
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      /conflict marker/
    );
  });
}

for (const kind of ['binary', 'delete']) {
  it(`requires explicit resolution of marker-free conflicts (${kind})`, async t => {
    const { source, manager, deps } = await setup(t);
    const task = job('j_explicit', { title: 'resolve', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    if (kind === 'binary') {
      await writeFile(join(root, 'README.md'), 'job\0');
    } else {
      await rm(join(root, 'README.md'));
    }
    await writeFile(
      join(source, 'README.md'),
      kind === 'binary' ? 'main\0' : 'main'
    );
    git(source, ['commit', '-am', 'main']);
    const workspace = await manager.prepare(task, repo);
    const scratch = deps.paths.job(task.id).scratch;
    await mkdir(scratch, { recursive: true });
    const wrong = join(
      scratch,
      `merge-resolved-${git(root, ['rev-parse', 'HEAD'])}`
    );
    await writeFile(wrong, '');
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      /explicitly/
    );
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.match(result.error ?? '', /explicitly/);
    assert.ok(git(root, ['ls-files', '-u']));
    const { gitDir, baseCommit } = workspace;
    assert.ok(gitDir);
    const { mode } = await stat(gitDir);
    await chmod(gitDir, 0o555);
    try {
      if (kind === 'binary') {
        await writeFile(join(root, 'README.md'), 'resolved\0');
      } else {
        await rm(join(root, 'README.md'));
      }
      assert.ok(git(root, ['ls-files', '-u']));
      assert.ok(
        workspace.baseUpdate?.includes(
          `touch "$TMPDIR/merge-resolved-${baseCommit}"`
        )
      );
      await writeFile(join(scratch, `merge-resolved-${baseCommit}`), '');
    } finally {
      await chmod(gitDir, mode);
    }
    await clearScratch(scratch, workspace.pendingMerge);
    await assert.rejects(stat(wrong), { code: 'ENOENT' });
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const done = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(done.error, null);
    if (kind === 'binary') {
      assert.equal(git(root, ['show', 'HEAD:README.md']), 'resolved\0');
    } else {
      assert.equal(git(root, ['ls-files', 'README.md']), '');
    }
  });
}

for (const committed of [false, true]) {
  it(`resumes landed continuations after main advances (committed ${committed})`, async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    const fixCommit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['branch', 'topic']);
    const task = job('j_landed', {
      title: 'repair',
      metadata: { fixBranch: 'topic', fixCommit },
    });
    const { root, branch } = await manager.prepare(task, repo);
    await writeFile(join(root, 'demo.test.js'), 'repair');
    if (committed) {
      git(root, ['add', '.']);
      git(root, ['commit', '-m', 'repair']);
    }
    git(source, ['commit', '--allow-empty', '-m', 'advance']);
    const workspace = await manager.prepare({ ...task, branch }, repo);
    assert.equal(workspace.branch, branch);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(result.testsOnlyFix, true);
    assert.equal(git(root, ['show', 'HEAD:demo.test.js']), 'repair');
    git(root, [
      'merge-base',
      '--is-ancestor',
      git(source, ['rev-parse', 'HEAD']),
      'HEAD',
    ]);
  });
}

for (const explicit of [false, true]) {
  it(`requires explicit staging after upstream removes ignore rules (${explicit})`, async t => {
    const { source, manager } = await setup(t);
    await writeFile(join(source, '.gitignore'), 'private.txt\n');
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'ignore']);
    const repo = project(source),
      task = job('j_ignore', { title: 'ignore', metadata: {} });
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'private.txt'), 'secret');
    git(source, ['rm', '.gitignore']);
    git(source, ['commit', '-m', 'remove rule']);
    await manager.prepare(task, repo);
    if (explicit) {
      git(root, ['add', 'private.txt']);
    }
    git(source, ['commit', '--allow-empty', '-m', 'again']);
    const workspace = await manager.prepare(task, repo);
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    assert.equal(
      git(root, ['ls-files', 'private.txt']),
      explicit ? 'private.txt' : ''
    );
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(
      git(root, ['ls-tree', '--name-only', 'HEAD', 'private.txt']),
      explicit ? 'private.txt' : ''
    );
    const contents = await readFile(join(root, 'private.txt'), 'utf8');
    assert.equal(contents, 'secret');
  });
}

for (const interrupt of [
  'none',
  'read-tree',
  'update-index',
  'edited',
  'staged',
]) {
  it(`resumes unresolved merges across base advances after ${interrupt}`, async t => {
    const { source, manager, deps } = await setup(t);
    const repo = project(source),
      task = job('j_resume', { title: 'resume', metadata: {} });
    const first = await manager.prepare(task, repo);
    const { root } = first;
    await writeFile(join(root, 'README.md'), 'job\n');
    await writeFile(join(source, 'README.md'), 'main\n');
    git(source, ['commit', '-am', 'move']);
    const previous = git(source, ['rev-parse', 'HEAD']);
    if (interrupt === 'none') {
      await manager.prepare(task, repo);
    } else {
      const context = createWorkspaceContext(deps);
      const run = context.run;
      context.run = async (args, options) => {
        const result = await run(args, options);
        if (
          args[0] === (interrupt === 'read-tree' ? interrupt : 'update-index')
        ) {
          throw new Error('interrupted');
        }
        return result;
      };
      await assert.rejects(integrateBase(context, first, task), /interrupted/);
    }
    const resolved = interrupt === 'edited' || interrupt === 'staged';
    if (resolved) {
      await writeFile(join(root, 'README.md'), 'resolution\n');
      if (interrupt === 'staged') {
        git(root, ['add', 'README.md']);
      }
    }
    git(source, ['commit', '--allow-empty', '-m', 'advance']);
    for (let i = 0; i < 2; i++) {
      const pending = await manager.prepare(task, repo);
      if (resolved) {
        assert.equal(git(root, ['show', ':README.md']), 'resolution');
        continue;
      }
      assert.equal(pending.baseCommit, previous);
      const contents = await readFile(join(root, 'README.md'), 'utf8');
      assert.match(contents, /<<<<<<<.*\njob/);
    }
    await writeFile(join(root, 'README.md'), 'resolution\n');
    const workspace = await manager.prepare(task, repo);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(git(root, ['show', 'HEAD:README.md']), 'resolution');
    git(root, [
      'merge-base',
      '--is-ancestor',
      git(source, ['rev-parse', 'HEAD']),
      'HEAD',
    ]);
  });
}

for (const attrs of ['', '-diff', 'conflict-marker-size=11']) {
  it(`accepts local Setext headings and rejects unresolved conflicts (${attrs})`, async t => {
    const { source, manager } = await setup(t);
    await writeFile(
      join(source, '.gitattributes'),
      attrs ? `README.md ${attrs}\n` : ''
    );
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'attrs']);
    const repo = project(source),
      task = job('j_markers', { title: 'heading', metadata: {} });
    const { root } = await manager.prepare(task, repo);
    const heading = 'Heading\n=======\n';
    await writeFile(join(root, 'heading.md'), heading);
    await writeFile(join(root, 'README.md'), 'job\n');
    await writeFile(join(source, 'README.md'), 'main\n');
    git(source, ['commit', '-am', 'move']);
    const workspace = await manager.prepare(task, repo);
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      /conflict marker/
    );
    const refused = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.match(refused.error ?? '', /conflict marker/);
    await writeFile(join(root, 'README.md'), heading);
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(git(root, ['show', 'HEAD:heading.md']), heading.trim());
  });
}

describe('the end of a job in a project folder', () => {
  useFixtureUmask();

  it('runs no git in the checkout while an agent user could set what it runs', async t => {
    const { source, manager } = await setup(t, true);
    const repo = project(source);
    const task = job('j_sparse', { title: 'work', metadata: {} });
    const workspace = await manager.prepare(task, repo);
    const { root } = workspace;
    await writeFile(join(root, 'work.txt'), 'work\n');
    const target = git(source, ['rev-parse', 'HEAD']);
    git(source, ['sparse-checkout', 'set', '--cone', '.']);

    const reason = /extensions\.worktreeConfig on/;
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      reason
    );
    await assert.rejects(
      manager.compareTarget(workspace, task, target),
      reason
    );
    const input = { ...completion, workspace, job: task };
    const refused = await manager.finalize(input);
    assert.match(refused.error ?? '', reason);
    assert.ok(refused.error?.includes(`stay in ${root}.`), refused.error ?? '');
    assert.equal(refused.commit, null);
    assert.equal(refused.kept, undefined);

    git(source, ['config', '--unset', 'extensions.worktreeConfig']);
    assert.equal(git(root, ['status', '--porcelain']), '?? work.txt');
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const saved = await manager.finalize(input);
    assert.equal(saved.error, null);
    assert.equal(git(root, ['show', 'HEAD:work.txt']), 'work');
  });

  it('tells a job without a branch only the reason, since it has nothing to save', async t => {
    const { source, manager } = await setup(t, true);
    const review = job('j_review', { mode: 'ro', kind: 'review' });
    const workspace = await manager.prepare(review, project(source));
    git(source, ['sparse-checkout', 'set', '--cone', '.']);

    const refused = await manager.finalize({
      ...completion,
      workspace,
      job: review,
    });
    assert.match(refused.error ?? '', /extensions\.worktreeConfig on/);
    assert.doesNotMatch(refused.error ?? '', /not committed|retry the job/);
  });
});
