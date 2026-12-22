import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { PermanentJobError } from '../errors.mjs';
import { finalizeWorkspace } from '../finalize.mjs';
import { gitConfigEnv, gitEnv } from '../git.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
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
  const manager = createWorkspaceManager(deps);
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
        refs?.replace(
          'ref: refs/heads/main\trefs/heads/vespiary/j_hidden\n',
          ''
        ) ?? null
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
      const { probe } = context;
      let reads = 0;
      context.probe = async (args, options) => {
        const refs = await probe(args, options);
        if (!refs || !args.includes('ls-remote') || ++reads === 1) {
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
            return null;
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
