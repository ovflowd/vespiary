/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';
import { useFixtureUmask } from '#test/host.mjs';

import { PermanentJobError } from '../errors.mjs';
import { finalizeWorkspace } from '../finalize.mjs';
import { keepStopped } from '../finish-failure.mjs';
import { gitConfigEnv, gitEnv } from '../git.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { completion, job, project, setup } from './workspace-fixture.mjs';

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

  for (const namespace of ['local', 'remote']) {
    it(`refuses an occupied ${namespace} rebuild destination before starting from the target`, async t => {
      const { source, manager } = await setup(t);
      const target = git(source, ['rev-parse', 'main']);
      git(source, ['switch', '-qc', 'old']);
      git(source, ['commit', '--allow-empty', '-qm', 'old fix']);
      const occupied = git(source, ['rev-parse', 'HEAD']);
      git(source, ['branch', 'topic-r1']);
      git(source, ['switch', '-q', 'main']);
      const repo =
        namespace === 'local'
          ? project(source)
          : {
              ...project(source),
              sourceKind: /** @type {const} */ ('git'),
              source: `file://${source}`,
            };
      const rebuild = job('j_rebuild', {
        createdBy: 'merge-queue',
        baseRef: 'main',
        branch: 'topic-r1',
        metadata: { rebuild: true },
      });
      await assert.rejects(
        manager.prepare(rebuild, repo),
        /destination topic-r1 is occupied/
      );
      const tree = await manager.prepare({ ...rebuild, branch: null }, repo);
      assert.equal(git(tree.cwd, ['rev-parse', 'HEAD']), target);
      assert.equal(git(source, ['rev-parse', 'topic-r1']), occupied);
    });
  }

  for (const clone of ['blobless', 'full', 'legacy blobless']) {
    it(`prepares the pinned binary diff offline on a ${clone} rebuild checkout`, async t => {
      const { source, manager } = await setup(t);
      git(source, ['config', 'uploadpack.allowFilter', 'true']);
      git(source, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
      const target = git(source, ['rev-parse', 'main']);
      git(source, ['switch', '-qc', 'topic']);
      const range = [];
      for (const byte of [1, 2]) {
        await writeFile(
          join(source, 'binary'),
          Buffer.from([0, byte, 0, byte])
        );
        git(source, ['add', 'binary']);
        git(source, ['commit', '-qm', `binary ${byte}`]);
        range.push(git(source, ['rev-parse', 'HEAD']));
      }
      const [rebuildBase, rebuildHead] = range;
      const tree = await manager.prepare(
        job('j_rebuild', {
          createdBy: 'merge-queue',
          baseRef: 'main',
          prompt: `Resolve the integration failure of j_reviewed. Your checkout is the current main. The approved change is ${rebuildBase}..${rebuildHead} on branch topic.`,
          metadata: {
            rebuild: true,
            ...(clone !== 'legacy blobless' && { rebuildBase, rebuildHead }),
          },
        }),
        {
          ...project(source),
          sourceKind: 'git',
          source: `file://${source}`,
          providerOverrides: { clone: clone === 'full' ? 'full' : 'blobless' },
        }
      );
      assert.equal(git(tree.cwd, ['rev-parse', 'HEAD']), target);
      const diff = git(tree.cwd, [
        '-c',
        `remote.origin.url=file://${source}/unavailable`,
        'diff',
        '--binary',
        rebuildBase,
        rebuildHead,
        '--',
      ]);
      assert.match(diff, /GIT binary patch/);
    });
  }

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
    // Their setup command would run in the owner's own folder.
    const checks = {
      mode: /** @type {const} */ ('ro'),
      createdBy: 'merge-queue',
      metadata: { checks: [['true']] },
    };
    await assert.rejects(
      manager.prepare(job('j_plain3', checks), project(folder)),
      { name: 'PermanentJobError', message: /not a git repository: checks/ }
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

for (const [stopping, reason] of Object.entries({
  timeout: 'time limit',
  cancelled: 'cancelled',
  lost: 'connection lost',
})) {
  it(`keeps local edits after ${reason} outside the branch and checks`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_stopped', {
      kind: 'agent',
      leaseNode: 'n1',
      metadata: {},
    });
    const repo = project(source);
    const first = await manager.prepare(task, repo);
    const refs = git(source, ['show-ref']);
    await writeFile(join(first.root, 'README.md'), 'partial');
    await writeFile(join(first.root, '.gitignore'), 'ignored\n');
    await writeFile(join(first.root, 'ignored'), 'excluded');
    await writeFile(join(first.root, 'new'), Buffer.from([0, 255]));
    const runtime = /** @type {ExecutorRuntime} */ ({
      workspaces: manager,
    });
    const item = /** @type {TrackedJob} */ ({
      id: task.id,
      stopping,
      state: { workspace: first, job: { ...task, project: repo } },
    });
    await keepStopped(runtime, item, null);
    assert.equal(git(source, ['show-ref']), refs);
    const unfinished = { node: 'n1', id: task.id, reason };
    const copy = { ...task, id: 'j_copy', metadata: { unfinished } };
    const next = await manager.prepare(copy, repo);
    assert.equal(next.recovered, true);
    assert.equal(git(next.root, ['rev-parse', 'HEAD']), first.baseCommit);
    assert.equal(next.created, true);
    const read = await readFile(join(next.root, 'README.md'), 'utf8');
    assert.equal(read, 'partial');
    const binary = await readFile(join(next.root, 'new'));
    assert.deepEqual(binary, Buffer.from([0, 255]));
    await assert.rejects(readFile(join(next.root, 'ignored')), {
      code: 'ENOENT',
    });
    const away = await manager.prepare(
      { ...copy, id: 'j_elsewhere', leaseNode: 'n2' },
      repo
    );
    assert.equal(away.recovered, false);
    assert.equal(git(away.root, ['status', '--porcelain']), '');
    const retained = await manager.prepare(
      { ...task, metadata: { unfinished } },
      repo
    );
    assert.equal(retained.recovered, true);
    const ignored = await readFile(join(retained.root, 'ignored'), 'utf8');
    assert.equal(ignored, 'excluded');
    const fresh = await manager.prepare(
      { ...task, metadata: { unfinished: { ...unfinished, fresh: true } } },
      repo
    );
    assert.equal(git(fresh.root, ['status', '--porcelain']), '');
  });
}
