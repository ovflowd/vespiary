/** @import { Entry } from '#git/queue/types.d.ts' */
/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { Project, Job as JobType } from '#services/models.d.ts' */
/** @import { Workspace } from '../workspace-types.d.ts' */

import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { failBody } from '#cluster/schemas.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { contiguous } from '#git/queue/range-approval.mjs';
import { assertRange } from '#git/queue/reviewed-range.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { by, changes, head, finish } from '#test/review.mjs';
import { waitUntil } from '#test/wait.mjs';

import { git as runGit, gitEnv } from '../git.mjs';
import { applyApproved, replay } from '../replay.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

const ended = ['succeeded', 'failed', 'parked'];
const withoutReview = { review: { enabled: false } };

/** @import {TestContext} from 'node:test' */
/** @param {string} dir - Checkout
 * @param {Record<string,string>} files - Content by path */
const write = async (dir, files) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
};

/**
 * A job that pushes its branch and whose target moves while its agent runs.
 * @param {TestContext} t - Cleanup scope
 * @param {{base?:Record<string,string>,work:Record<string,string>,move:Record<string,string>,overrides?:Record<string,{[key:string]:unknown}>,noSession?:boolean,baseRequeues?:number}} change - Files before the job, of the job and of the target
 * @returns {Promise<{ h: ExecutorHarness; id: string; project: Project; root: string; source: string; start: string; tip: string; hold(): Promise<string>; commit(files: Record<string,string>): Promise<string>; done(): ReturnType<typeof waitForState>; again(): Promise<() => ReturnType<typeof waitForState>>; next(metadata?: Record<string, unknown>): Promise<string>; follow(files: Record<string, string>, target?: Record<string, string>, metadata?: Record<string, unknown>): Promise<JobType>; review(commit?: string): Promise<{ job: JobType & { position?: number; reviewStopped?: true; }; workspace: Workspace; }>; }>}
 */
async function movedRun(
  t,
  { base, work, move, overrides, baseRequeues, noSession }
) {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  /**
   * @param {Record<string,string>} files - Content by path
   * @returns {Promise<string>}
   */
  const commit = async files => {
    await write(source, files);
    git(source, ['add', '.']);
    git(source, ['commit', '--quiet', '-m', 'target']);
    return git(source, ['rev-parse', 'HEAD']);
  };
  let start = git(source, ['rev-parse', 'HEAD']);
  if (base) {
    start = await commit(base);
  }
  const project = await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    providerOverrides: overrides,
  });
  const { id } = await h.services.queue.enqueue(
    {
      project: project.id,
      title: 'Edit',
      prompt: 'Go.',
      provider: 'claude',
      maxAttempts: 1,
      metadata: { targetCommit: 'claimed', targetConflicts: ['claimed'] },
    },
    by
  );
  if (baseRequeues) {
    await h.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      JSON.stringify({ baseRequeues }),
      id,
    ]);
  }
  const pid = join(h.paths.home, 'pid');
  let runs = 0;
  /**
   * Hold the next run of the agent.
   * @returns {Promise<string>}
   */
  const hold = async () => {
    runs += 1;
    const pause = join(h.paths.home, `pause-${runs}`);
    await writeFile(pause, '');
    await rm(pid, { force: true });
    await h.agentEnv({
      FAKE_AGENT_PAUSE_DIR: h.paths.home,
      FAKE_AGENT_PAUSE_FILE: pause,
      FAKE_AGENT_PIDFILE: pid,
    });
    return pause;
  };
  if (noSession) {
    const lines = await readFile(h.linesFile, 'utf8');
    await writeFile(h.linesFile, lines.replaceAll('sess-1', '--option'));
  }
  const first = await hold();
  await executor.start();
  await waitUntil(() => pathExists(pid));
  const root = h.paths.worktree('demo', id);
  await write(root, work);
  const tip = await commit(move);
  return {
    h,
    id,
    project,
    root,
    source,
    start,
    tip,
    hold,
    commit,
    /** @returns {ReturnType<typeof waitForState>} The settled job */
    async done() {
      await rm(first);
      return waitForState(h.services, id, ended);
    },
    /** Let the first run end and wait until the agent runs again.
     * @returns {Promise<() => ReturnType<typeof waitForState>>} Ends that run too */
    async again() {
      const second = join(h.paths.home, id);
      await writeFile(second, '');
      await rm(first);
      await waitUntil(async () => {
        const job = await h.services.jobs.get(id);
        assert.ok(!ended.includes(job.state), job.error ?? job.state);
        const marker = await readFile(second, 'utf8');
        return Boolean(marker);
      });
      return async () => {
        await rm(second);
        return waitForState(h.services, id, ended);
      };
    },
    /** Queue what follows for this executor.
     * @param {Record<string,unknown>} [metadata] - Fields to add
     * @returns {Promise<string>}
     */
    async next(metadata) {
      await h.services.reviews.tick();
      const [job] = await h.services.queue.list();
      assert.ok(job);
      await h.store.run(
        "UPDATE jobs SET provider = 'claude', model = NULL, node_affinity = NULL, metadata = ? WHERE id = ?",
        [JSON.stringify({ ...job.metadata, ...metadata }), job.id]
      );
      return job.id;
    },
    /** Run the job that follows until it ends.
     * @param {Record<string,string>} files - Content its agent writes
     * @param {Record<string,string>} [target] - Content the target gains meanwhile
     * @param {Record<string,unknown>} [metadata] - Fields to add to the job
     * @this {Awaited<ReturnType<typeof movedRun>>}
     * @returns {Promise<JobType>}
     */
    async follow(files, target, metadata) {
      const pause = await hold();
      const job = await this.next(metadata);
      await waitUntil(() => pathExists(pid));
      await write(h.paths.worktree('demo', job), files);
      if (target) {
        await commit(target);
      }
      await rm(pause);
      return waitForState(h.services, job, ended);
    },
    /**
     * Check out the review that follows.
     * @param {string} [revision] - Select the review of this commit
     * @returns {Promise<{ job: JobType & { position?: number; reviewStopped?: true; }; workspace: Workspace; }>}
     */
    async review(revision) {
      await h.services.reviews.tick();
      const jobs = await h.services.queue.list();
      const job = jobs.find(
        item =>
          item.kind === 'review' &&
          (!revision || item.metadata.reviewCommit === revision)
      );
      assert.ok(job);
      const manager = createWorkspaceManager({
        paths: h.paths,
        env: gitEnv({ PATH: process.env.PATH ?? '', HOME: h.paths.home }),
        log: h.ctx.log,
      });
      const workspace = await manager.prepare(job, project);
      return { job, workspace };
    },
  };
}

const list = '# Changelog\n\n## Unreleased\n\n- First.\n';
/** @type {Record<string,Parameters<typeof movedRun>[1]>} */
const merging = {
  'does not touch its files': {
    work: { 'README.md': 'job\n', new: 'job\n' },
    move: { upstream: 'main\n' },
  },
  'adds to the same list': {
    base: { 'CHANGELOG.md': list },
    work: { 'CHANGELOG.md': `${list}- Job.\n` },
    move: { 'CHANGELOG.md': `${list}- Main.\n` },
  },
};
for (const [name, change] of Object.entries(merging)) {
  it(`publishes on the updated base when the target ${name}`, async t => {
    const run = await movedRun(t, change);
    const { h, id, source, start, tip } = run;
    const job = await run.done();
    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(job.attempts, 0);
    const { metadata } = job;
    assert.equal(metadata.baseRequeues, undefined);
    assert.equal(metadata.baseCommit, tip);
    assert.equal(metadata.targetCommit, undefined);
    assert.equal(metadata.targetConflicts, undefined);
    assert.equal(metadata.pushed, true, job.pushError ?? '');
    assert.equal(metadata.commits, 1);
    const branch = `vespiary/${id}`;
    git(source, ['merge-base', '--is-ancestor', start, branch]);
    assert.equal(git(source, ['rev-parse', `${branch}^`]), tip);
    const files = Object.keys(change.work);
    for (const [path, text] of Object.entries(change.work)) {
      const saved = git(source, ['show', `${branch}:${path}`]);
      assert.equal(
        saved,
        path === 'CHANGELOG.md' ? `${list}- Main.\n- Job.` : text.trim()
      );
    }

    const { workspace: review } = await run.review();
    assert.equal(review.baseCommit, metadata.commit);
    assert.deepEqual(review.reviewFiles, files);
    assert.doesNotMatch(review.baseUpdate ?? '', /target has moved/);
    assert.equal(h.eventsOf('job.requeued').length, 0);
  });
}

it('has work reviewed that landed while the job ran, although the target moved on', async t => {
  const run = await movedRun(t, {
    work: { new: 'job\n' },
    move: { upstream: 'main\n' },
  });
  const { h, id, root, source, start } = run;
  git(root, ['add', '.']);
  git(root, ['commit', '--quiet', '-m', 'work']);
  const work = git(root, ['rev-parse', 'HEAD']);
  git(source, ['fetch', '--quiet', root, work]);
  git(source, ['reset', '--quiet', '--hard', work]);
  git(source, ['commit', '--quiet', '--allow-empty', '-m', 'later']);
  const { metadata } = await run.done();
  assert.equal(metadata.commit, work);
  assert.equal(metadata.baseCommit, start);
  assert.equal(metadata.commits, 1);
  await run.review();
  const { autopilot } = await h.services.jobs.get(id);
  assert.equal(autopilot?.status, 'reviewing');
});

it('goes back to its agent for a real conflict, to resolve only that', async t => {
  const run = await movedRun(t, {
    base: { 'CHANGELOG.md': list },
    work: { 'README.md': 'job\n', 'CHANGELOG.md': `${list}- Job.\n` },
    move: { 'README.md': 'main\n', 'CHANGELOG.md': `${list}- Main.\n` },
  });
  const { h, id, root, tip } = run;
  const end = await run.again();
  assert.equal(h.eventsOf('job.requeued').length, 0);
  const running = await h.services.jobs.get(id);
  assert.equal(running.error, null);
  assert.equal(running.state, 'running');
  const log = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
  assert.equal(log, `${list}- Main.\n- Job.\n`);
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  assert.match(readme, /<<<<<<<[\s\S]*job[\s\S]*main/);
  const prompt = await readFile(h.paths.job(id).prompt, 'utf8');
  assert.match(prompt, /so do not start over/);
  assert.match(prompt, /Rerun only the checks that the files in conflict/);
  assert.doesNotMatch(prompt, /Rerun checks on this tree/);
  await write(root, {
    'README.md': 'both\n',
  });
  const job = await end();
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.attempts, 0);
  assert.equal(job.metadata.baseRequeues, undefined);
  assert.equal(job.metadata.baseCommit, tip);
  assert.equal(job.metadata.targetCommit, undefined);
  assert.equal(job.metadata.pushed, true, job.pushError ?? '');
  const output = await readFile(h.paths.job(id).output, 'utf8');
  assert.match(output, /--resume.*sess-1/);
  const review = await run.review();
  assert.equal(review.job.metadata.reviewCommit, job.metadata.commit);
  assert.deepEqual(review.workspace.reviewFiles, ['CHANGELOG.md', 'README.md']);
});

const LINT_STAGED = join(
  import.meta.dirname,
  '../../../node_modules/lint-staged/bin/lint-staged.js'
);
const numbered = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';

it('runs a check that writes the index after its agent resolved only the files', async t => {
  const run = await movedRun(t, {
    base: {
      '.lintstagedrc.json': '{ "*.txt": "true" }\n',
      'list.txt': numbered,
    },
    work: {
      'README.md': 'job\n',
      'list.txt': numbered.replace('9', 'job'),
    },
    move: {
      'README.md': 'main\n',
      'list.txt': numbered.replace('1', 'main'),
    },
    overrides: { mergeQueue: { checks: [[process.execPath, LINT_STAGED]] } },
  });
  const { h, id, root } = run;
  const end = await run.again();
  // As under Codex, the agent changes files and leaves the index as it is.
  assert.match(git(root, ['ls-files', '--unmerged']), /README\.md/);
  await write(root, { 'README.md': 'both\n' });
  const job = await end();
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(git(root, ['show', 'HEAD:README.md']), 'both');
  const output = await readFile(h.paths.job(id).output, 'utf8');
  assert.doesNotMatch(output, /Failed to back up original state/);
});

it('keeps the node and free retry if the provider reports no usable session', async t => {
  const run = await movedRun(t, {
    noSession: true,
    work: { 'README.md': 'job\n' },
    move: { 'README.md': 'main\n' },
  });
  const { h, id, root, tip } = run;
  const end = await run.again();
  const running = await h.services.jobs.get(id);
  assert.equal(running.error, null);
  assert.equal(running.state, 'running');
  await write(root, { 'README.md': 'both\n' });
  const job = await end();
  assert.equal(job.attempts, 0);
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.metadata.baseCommit, tip);
  assert.equal(h.eventsOf('job.requeued').length, 1);
});

it('pushes a branch that still conflicts when it may not go back again', async t => {
  const run = await movedRun(t, {
    work: { 'README.md': 'job\n' },
    move: { 'README.md': 'main\n' },
    baseRequeues: 3,
  });
  const { h, id, source, start, tip } = run;
  const job = await run.done();
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.metadata.pushed, true, job.pushError ?? '');
  assert.equal(job.metadata.baseCommit, start);
  assert.equal(job.metadata.targetCommit, tip);
  assert.deepEqual(job.metadata.targetConflicts, ['README.md']);
  assert.equal(git(source, ['show', `vespiary/${id}:README.md`]), 'job');
  await h.services.reviews.tick();
  const pending = await h.services.queue.list();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].mode, 'rw');
  assert.match(pending[0].title, /Refresh base/);
  assert.equal(pending[0].metadata.fixCommit, job.metadata.commit);
  const [alert] = h.eventsOf('alert').filter(e => e.data.jobId === id);
  assert.equal(alert.data.kind, 'branch.conflict');
  assert.equal(alert.data.severity, 'warning');
  assert.match(
    String(alert.data.text),
    /branch conflicts with the target in README\.md\.$/
  );
  const result = await h.services.jobs.readResult(id);
  assert.match(result ?? '', /^Conflicts with the target in README\.md\.\n\n/);
});

it('still rejects a conflict introduced after the work finished', async t => {
  const run = await movedRun(t, {
    work: { 'README.md': 'job\n' },
    move: { earlier: 'main\n' },
  });
  const work = await run.done();
  assert.equal(work.metadata.targetConflicts, undefined);
  await run.commit({ 'README.md': 'main\n' });
  await assert.rejects(
    run.review(),
    /blocked: stale base.*Resolve merge conflicts with the target in README\.md/
  );
});

it('checks recorded conflicts against the live target before review', async t => {
  for (const target of ['unchanged', 'moved', 'unavailable']) {
    await t.test(`target=${target}, autoFix=false`, async sub => {
      const run = await movedRun(sub, {
        work: { 'README.md': 'job\n' },
        move: { 'README.md': 'main\n' },
        baseRequeues: 3,
        overrides: { review: { autoFix: false } },
      });
      const { h, id, source, start, tip } = run;
      const work = await run.done();
      assert.equal(work.metadata.targetCommit, tip);
      assert.deepEqual(work.metadata.targetConflicts, ['README.md']);
      if (target === 'moved') {
        git(source, ['restore', '--source', start, '--', 'README.md']);
        const current = await run.commit({ upstream: 'main\n' });
        git(source, [
          'merge-tree',
          '--write-tree',
          current,
          work.metadata.commit,
        ]);
      }
      const hidden = `${source}-offline`;
      if (target === 'unavailable') {
        await rename(source, hidden);
      }
      try {
        await h.services.reviews.tick();
      } finally {
        if (target === 'unavailable') {
          await rename(hidden, source);
        }
      }
      const saved = await h.services.jobs.get(id);
      const queued = await h.services.queue.list();
      if (target === 'unchanged') {
        assert.equal(saved.autopilot?.status, 'blocked');
        assert.equal(queued.length, 0);
      } else {
        assert.equal(saved.autopilot?.status, 'reviewing');
        assert.equal(queued.length, 1);
        assert.equal(queued[0].mode, 'ro');
        assert.equal(queued[0].metadata.reviewCommit, work.metadata.commit);
      }
    });
  }
});

for (const [convergence, fixed] of /** @type {const} */ ([
  ['converge', false],
  ['strict', false],
  ['strict', true],
])) {
  it(`has everything reviewed that no review saw before a refresh (${convergence}, ${fixed ? 'fix' : 'work'})`, async t => {
    const conflicting = { 'README.md': 'job\n', 'danger.mjs': 'job\n' };
    const moved = { 'README.md': 'main\n', upstream: 'main\n' };
    const run = await movedRun(t, {
      work: fixed ? { feature: 'job\n' } : conflicting,
      move: fixed ? { earlier: 'main\n' } : moved,
      baseRequeues: 3,
      overrides: {
        review: { convergence },
        mergeQueue: {
          enabled: true,
          baseBranches: ['main'],
          mergeMethod: 'rebase',
        },
      },
    });
    const { h, source } = run;
    let work = await run.done();
    const base = fixed ? work.metadata.baseCommit : run.start;
    if (fixed) {
      const previous = work.metadata.commit;
      const { job } = await run.review();
      const review = await finish(h, changes.replace(head, previous), {
        baseCommit: previous,
        mergeSource: work.metadata.mergeSource,
      });
      assert.equal(review.id, job.id);
      work = await run.follow(conflicting, moved, { baseRequeues: 3 });
      assert.equal(work.metadata.fixCommit, previous);
      await h.store.run('UPDATE job_results SET text = ? WHERE job_id = ?', [
        'B1 fixed: a test\nChecks: passed',
        work.id,
      ]);
    }
    assert.deepEqual(work.metadata.targetConflicts, ['README.md']);

    await h.services.reviews.tick();
    const [queued] = await h.services.queue.list();
    assert.equal(queued.mode, 'rw');
    assert.match(queued.title, /^Refresh base/);
    const refresh = await run.follow({ 'README.md': 'both\n' });
    assert.match(refresh.title, /Refresh base/);
    assert.equal(refresh.mode, 'rw');
    assert.equal(refresh.state, 'succeeded', refresh.error ?? '');
    assert.equal(refresh.metadata.fixCommit, work.metadata.commit);

    const { job, workspace } = await run.review();
    assert.equal(job.parentId, refresh.id);
    assert.equal(job.metadata.reviewBase, base);
    assert.match(
      job.prompt,
      new RegExp(`Otherwise compare against ${base}\\.`)
    );
    assert.deepEqual(workspace.reviewFiles, [
      ...Object.keys(conflicting),
      ...(fixed ? ['feature'] : []),
    ]);
    const [, from] =
      /Use (\w+) as the base of the diff\./.exec(workspace.baseUpdate ?? '') ??
      [];
    const target = git(source, ['rev-parse', 'HEAD']);
    git(source, [
      'merge-base',
      '--is-ancestor',
      target,
      refresh.metadata.commit,
    ]);
    const diff = git(workspace.root, ['diff', from, 'HEAD']);
    assert.match(diff, /danger\.mjs/);
    assert.doesNotMatch(diff, /upstream|earlier/);
  });
}

it('rechecks work that no review or merge queue looks at again', async t => {
  const run = await movedRun(t, {
    work: { new: 'job\n' },
    move: { upstream: 'main\n' },
    overrides: withoutReview,
  });
  const { h, id, root, tip } = run;
  const end = await run.again();
  assert.equal(h.eventsOf('job.requeued').length, 0);
  const prompt = await readFile(h.paths.job(id).prompt, 'utf8');
  assert.match(
    prompt,
    /Preserve the merged changes\. Rerun checks on this tree/
  );
  const job = await end();
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.metadata.baseCommit, tip);
  assert.equal(job.metadata.baseRequeues, undefined);
  git(root, ['merge-base', '--is-ancestor', tip, 'HEAD']);
});

for (const used of [false, true]) {
  it(`keeps the first fix for the updated base unless it ran (ran ${used})`, async t => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-fix-'));
    const seen = join(dir.path, 'seen');
    if (!used) {
      await writeFile(seen, '');
    }
    const check = `test ! -e new || test -e '${seen}' || { touch '${seen}'; exit 1; }`;
    const run = await movedRun(t, {
      work: { new: 'job\n' },
      move: { upstream: 'main\n' },
      overrides: {
        ...withoutReview,
        mergeQueue: {
          checks: [['/bin/sh', '-c', check]],
          firstFixModel: 'claude:other',
        },
      },
    });
    const job = await run.done();
    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(job.metadata.baseCommit, run.tip);
    const launch = join(run.h.paths.job(run.id).dir, 'launch.json');
    const { gate } = await readJson(launch, null);
    assert.equal(gate.firstFix.spent, used);
    assert.equal(gate.firstFix.base, run.tip);
    assert.equal(gate.firstFix.invocation.model, 'other');
    const models = used ? undefined : ['claude-sonnet-5'];
    assert.deepEqual(job.metadata.reportedModels, models);
  });
}

it('finishes without a review when the merge queue checks the work', async t => {
  const run = await movedRun(t, {
    work: { new: 'job\n' },
    move: { upstream: 'main\n' },
    overrides: {
      ...withoutReview,
      mergeQueue: { enabled: true, baseBranches: ['main'] },
    },
  });
  const job = await run.done();
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.metadata.baseRequeues, undefined);
  assert.equal(job.metadata.baseCommit, run.tip);
});

for (const conflict of [false, true]) {
  it(`finishes a one-attempt review fix after main moves (conflict ${conflict})`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const { queue, reviews, projects } = h.services;
    const checks = join(h.paths.home, 'checks');
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
      providerOverrides: {
        review: { convergence: 'strict' },
        mergeQueue: {
          checks: [
            [
              process.execPath,
              '-e',
              `const fs=require('node:fs'); fs.appendFileSync(process.argv[1],fs.readFileSync('README.md','utf8').trim()+'\\n')`,
              checks,
            ],
          ],
        },
      },
    });
    const baseCommit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['commit', '--allow-empty', '-m', 'work']);
    const commit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['branch', 'topic']);
    await queue.enqueue(
      {
        project: project.id,
        maxAttempts: 1,
        title: 'work',
        provider: 'claude',
        prompt: 'edit',
        branch: 'topic',
      },
      by
    );
    await finish(h, 'done', { commit, baseCommit }, h.ctx.nodeId);
    await reviews.tick();
    await finish(
      h,
      changes.replace(head, commit),
      { baseCommit: commit },
      h.ctx.nodeId
    );
    await reviews.tick();
    const [fix] = await queue.list();
    assert.equal(fix.metadata.fixCommit, commit);
    // Give this strict review fixture the single attempt used by convergence
    // fixes and route it to the harness's local fake provider.
    await h.store.run(
      "UPDATE jobs SET max_attempts = 1, provider = 'claude' WHERE id = ?",
      [fix.id]
    );
    const pause = join(h.paths.home, 'pause');
    const pid = join(h.paths.home, 'pid');
    await writeFile(pause, '');
    await h.agentEnv({
      FAKE_AGENT_PAUSE_DIR: h.paths.home,
      FAKE_AGENT_PAUSE_FILE: pause,
      FAKE_AGENT_PIDFILE: pid,
    });
    await executor.start();
    const startedFix = await waitForState(h.services, fix.id, [
      'running',
      'failed',
      'parked',
    ]);
    assert.equal(startedFix.state, 'running', startedFix.error ?? '');
    await waitUntil(() => pathExists(pid));
    const root = h.paths.worktree('demo', fix.id);
    await writeFile(join(root, 'README.md'), 'job\n');
    await writeFile(join(root, 'new'), 'draft');
    await writeFile(
      join(source, conflict ? 'README.md' : 'upstream'),
      'main\n'
    );
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'move']);
    const tip = git(source, ['rev-parse', 'HEAD']);
    if (conflict) {
      const second = join(h.paths.home, fix.id);
      await writeFile(second, '');
      await rm(pause);
      await waitUntil(async () => {
        const job = await h.services.jobs.get(fix.id);
        assert.ok(!ended.includes(job.state), job.error ?? job.state);
        const marker = await readFile(second, 'utf8');
        return Boolean(marker);
      });
      assert.equal(git(root, ['rev-parse', 'MERGE_HEAD']), tip);
      const text = await readFile(join(root, 'README.md'), 'utf8');
      assert.match(text, /<<<<<<<[\s\S]*job[\s\S]*main/);
      await writeFile(join(root, 'README.md'), 'resolved');
      assert.ok(git(root, ['ls-files', '-u']));
      await rm(second);
    } else {
      await rm(pause);
    }
    const done = await waitForState(h.services, fix.id, ended);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 0);
    const runs = await readFile(checks, 'utf8');
    assert.equal(runs, conflict ? 'job\nresolved\n' : 'job\njob\n');
    assert.equal(done.metadata.gatePassed, true);
    assert.equal(done.resultSummary, 'Done: all good.');
    const output = await readFile(h.paths.job(fix.id).output, 'utf8');
    assert.equal(output.includes('--resume'), conflict);
    assert.equal(done.metadata.baseRequeues, undefined);
    assert.equal(done.metadata.baseCommit, tip);
    assert.equal(done.metadata.targetCommit, undefined);
    assert.equal(git(root, ['show', 'HEAD:new']), 'draft');
    assert.equal(
      git(root, ['show', 'HEAD:README.md']),
      conflict ? 'resolved' : 'job'
    );
  });
}

it('bounds what older satellites send back, on the node holding the worktree and without spending attempts', async () => {
  await using h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const { projects, queue } = h.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const { id } = await queue.enqueue(
    { project: project.id, title: 'edit', prompt: 'edit', maxAttempts: 1 },
    by
  );
  for (let move = 1; move <= 4; move++) {
    const job = await queue.lease({ nodeId: 'worker' });
    assert.ok(job);
    if (move === 2) {
      // A primary upgraded with a retry already on disk.
      await h.store.run('UPDATE jobs SET error = ? WHERE id = ?', [
        'blocked: stale base (previous)',
        id,
      ]);
      await queue.markRunning(id, job.leaseToken);
      const running = await h.services.jobs.get(id);
      assert.equal(running.error, null);
    }
    const { jobId, leaseToken, ...failure } = failBody.parse({
      jobId: job.id,
      leaseToken: job.leaseToken,
      error: `blocked: stale base (${head}). Recheck work on the updated base.`,
      baseMoved: true,
      retryable: true,
      exitCode: 0,
    });
    const result = await queue.fail(jobId, leaseToken, failure);
    assert.equal(result.attempts, 0);
    assert.equal(result.error, move === 4 ? failure.error : null);
    assert.equal(result.state, move === 4 ? 'failed' : 'queued');
    const other = await queue.lease({ nodeId: 'other' });
    assert.equal(other, null);
  }

  await queue.retry(id, by);
  const again = await queue.lease({ nodeId: 'worker' });
  assert.ok(again);
  const moved = await queue.fail(again.id, again.leaseToken, {
    baseMoved: true,
    error: 'base moved',
  });
  assert.equal(moved.state, 'queued');
  assert.equal(moved.metadata.baseRequeues, 1);
});

for (const suffix of [
  '\n  - Requires migration.\n',
  '\n \n\n\n  Wrapped paragraph.\n',
]) {
  it(`leaves shared list continuations unresolved (${suffix.trim()})`, async t => {
    const run = await movedRun(t, {
      base: { 'CHANGELOG.md': list },
      work: { 'CHANGELOG.md': `${list}- Job.\n${suffix}` },
      move: { 'CHANGELOG.md': `${list}- Main.\n${suffix}` },
    });
    const end = await run.again();
    assert.equal(run.h.eventsOf('job.requeued').length, 0);
    const text = await readFile(join(run.root, 'CHANGELOG.md'), 'utf8');
    assert.match(text, /<<<<<<<[\s\S]*Job\.[\s\S]*Main\.[\s\S]*>>>>>>>/);
    const resolved = `${list}- Main.\n${suffix}- Job.\n${suffix}`;
    await write(run.root, { 'CHANGELOG.md': resolved });
    const job = await end();
    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(
      git(run.source, ['show', `vespiary/${run.id}:CHANGELOG.md`]),
      resolved.trim()
    );
  });
}

for (const path of ['regression.test.mjs', 'example.snap', 'feature.mjs']) {
  it(`preserves owner escalation across automatic list merges (${path})`, async t => {
    const log =
      path === 'example.snap' ? 'docs/Changes here.md' : 'CHANGELOG.md';
    const run = await movedRun(t, {
      base: { [log]: list },
      work: { [log]: `${list}- Job.\n` },
      move: { earlier: 'main\n' },
      overrides: { review: { convergence: 'strict' } },
    });
    const { h, id } = run;
    const { metadata } = await run.done();
    await run.review();
    await finish(h, changes.replace(head, metadata.commit), {
      baseCommit: metadata.commit,
      mergeSource: metadata.mergeSource,
    });
    const fix = await run.follow(
      { [path]: 'repair\n' },
      { [log]: `${list}- Main.\n` }
    );
    assert.equal(fix.state, 'succeeded', fix.error ?? '');
    await h.store.run('UPDATE job_results SET text = ? WHERE job_id = ?', [
      'B1 fixed: a test\nChecks: passed',
      fix.id,
    ]);
    await h.services.reviews.tick();
    const { autopilot } = await h.services.jobs.get(id);
    const testsOnly = path !== 'feature.mjs';
    assert.equal(fix.metadata.testsOnlyFix, testsOnly);
    assert.equal(autopilot?.status, testsOnly ? 'needs owner' : 'reviewing');
    if (!testsOnly) {
      const { workspace } = await run.review();
      assert.deepEqual(workspace.reviewFiles, [log, path]);
    }
  });
}

for (const repair of [false, true]) {
  it(`keeps committed work linear through two target advances (repair ${repair})`, async t => {
    const run = await movedRun(t, {
      work: { 'README.md': 'job\n' },
      move: { upstream: 'main\n' },
      overrides: {
        mergeQueue: {
          enabled: true,
          baseBranches: ['main'],
          mergeMethod: 'rebase',
          conflicts: repair,
        },
      },
    });
    const { root, source, start, tip } = run;
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'work']);
    const mergeHead = git(root, ['rev-parse', 'HEAD']);
    const job = await run.done();
    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(job.metadata.commit, mergeHead);
    assert.equal(job.metadata.baseCommit, start);
    assert.equal(job.metadata.targetCommit, tip);
    git(source, ['commit', '--allow-empty', '-qm', 'later']);
    const baseCommit = git(source, ['rev-parse', 'HEAD']);
    const apply = repair ? replay : applyApproved;
    await apply(
      /** @type {any} */ ({ run: runGit }),
      /** @type {any} */ ({
        workspace: { root: source, baseCommit },
        job: {
          metadata: { reviewedBase: start, mergeHead, mergeMethod: 'rebase' },
        },
        gitUser: { name: 'Queue', email: 'queue@example.org' },
      }),
      { cwd: source, env: { PATH: process.env.PATH ?? '', HOME: source } }
    );
    assert.equal(git(source, ['log', '-1', '--format=%P']), baseCommit);
    assert.equal(git(source, ['show', 'HEAD:README.md']), 'job');
  });
}

for (const timing of ['before', 'during']) {
  it(`reviews the shared base when main advances ${timing} a rebase continuation`, async t => {
    const run = await movedRun(t, {
      work: { 'feature.mjs': 'first\n' },
      move: { upstream: 'main\n' },
      overrides: {
        review: { convergence: 'strict' },
        mergeQueue: {
          enabled: true,
          baseBranches: ['main'],
          mergeMethod: 'rebase',
        },
      },
    });
    const { h, source, project } = run;
    const parent = await run.done();
    assert.equal(parent.state, 'succeeded', parent.error ?? '');
    const move = { newfile: 'target only\n' };
    if (timing === 'before') {
      await run.commit(move);
    }
    const pause = await run.hold();
    const { id } = await h.services.queue.enqueue(
      {
        project: project.id,
        parentId: parent.id,
        title: 'Continue',
        prompt: 'Continue.',
        provider: 'claude',
      },
      by
    );
    await waitUntil(() => pathExists(join(h.paths.home, 'pid')));
    await write(h.paths.worktree('demo', id), { 'feature.mjs': 'second\n' });
    if (timing === 'during') {
      await run.commit(move);
    }
    await rm(pause);
    const work = await waitForState(h.services, id, ended);
    assert.equal(work.state, 'succeeded', work.error ?? '');
    const revision = String(work.metadata.commit);
    const target = git(source, ['rev-parse', 'main']);
    const shared = git(source, ['merge-base', target, revision]);
    assert.equal(shared, run.tip);
    assert.equal(work.metadata.baseCommit, shared);
    assert.equal(work.metadata.targetCommit, target);
    const { workspace } = await run.review(revision);
    assert.deepEqual(workspace.reviewFiles, ['feature.mjs']);
    const entry = /** @type {Entry} */ ({
      id,
      head: revision,
    });
    const { bases } = await contiguous(h.ctx, project, entry, { rows: [] });
    assert.deepEqual(bases, [shared]);
    await assertRange(
      {
        cwd: source,
        env: gitEnv({ PATH: process.env.PATH ?? '', HOME: source }),
      },
      { head: revision, reviewedBase: bases[0] },
      target,
      'rebase'
    );
  });
}
