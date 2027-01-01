/** @import { Entry } from '#git/queue/types.d.ts' */
/** @import { ModuleContext } from '../../types.d.ts' */
/** @import { ExecutorOptions } from '../types.d.ts' */
/** @import { createExecutor } from '../executor.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { ManualClock } from '#test/types.d.ts' */
/** @import { createEventBus } from '#core/events.mjs' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { createPaths } from '#core/paths.mjs' */

import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { readJson } from '#core/fs.mjs';
import { createLogger } from '#core/logger.mjs';
import { control } from '#git/queue/control.mjs';
import { digest } from '#git/queue/policy.mjs';
import { processProject } from '#git/queue/processor.mjs';
import { readLane } from '#git/queue/state.mjs';
import { asDaemonReview } from '#test/daemon-review.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  reviewOptions,
  waitForState,
} from '#test/executor.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { gitEnv } from '../git.mjs';
import { createWorkspaceManager } from '../workspace.mjs';

/** @import {TestContext} from 'node:test' */
/** @import {Job,Project} from '#services/types.d.ts' */

/** Approved work next to a target that moved on, with a real executor for
 * everything the queue starts.
 * @param {TestContext} t - Cleanup
 * @param {object} policy - Queue settings
 * @param {string[]} names - One new file per entry
 * @param {string} [setupCommand] - Also stands in for an agent's edits
 * @returns {Promise<{ source: string; ids: string[]; until: (state: string, rows?: string[]) => Promise<(Entry | undefined)[]>; p: Project; ctx: ModuleContext; executor(overrides?: Partial<ExecutorOptions>): ReturnType<typeof createExecutor>; linesFile: string; agentEnv(env: Record<string, string>): Promise<void>; track(dir: string): void; services: Services; store: Store; storePath: string | null; clock: ManualClock; events: ReturnType<typeof createEventBus>; recorded: VespiaryEvent[]; paths: ReturnType<typeof createPaths>; nodeId: string; eventsOf(type: string): VespiaryEvent[]; cleanup(): Promise<void>; [Symbol.asyncDispose](): PromiseLike<void>; }>}
 */
async function fixture(t, policy, names, setupCommand) {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const options = await reviewOptions(h.paths.home, setupCommand);
  const executor = h.executor(options);
  cleanupExecutors(t, h, executor);
  const { services, ctx } = h;
  await services.settings.update('swarm', { provider: 'claude' });
  const url = `file://${source}`;
  const p = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: url,
    defaultBranch: 'main',
    pushBranches: true,
    setupCommand,
    providerOverrides: {
      review: { enabled: false },
      mergeQueue: {
        enabled: true,
        requireSignature: false,
        approvalMode: 'standing',
        ...policy,
      },
    },
  });
  // The source is a folder, which has no host to ask for required checks.
  ctx.requiredChecks = async () => async () => true;
  await addOwner(h, 'operator');
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  const by = { by: 'test' };
  /** @param {string} resultSummary - Reply
   * @param {object} metadata - Git evidence */
  async function finish(resultSummary, metadata) {
    const job = await services.queue.lease({ nodeId: 'node' });
    assert.ok(job);
    if (job.mode === 'rw') {
      await services.queue.markRunning(job.id, job.leaseToken, {
        branch: job.title,
      });
    }
    await services.queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource: digest(url), ...metadata },
    });
  }
  /** @param {string} name - New file and subject */
  async function commit(name) {
    await writeFile(join(source, name), `${name}\n`);
    git(source, ['add', name]);
    git(source, ['commit', '-qm', name]);
  }
  const base = git(source, ['rev-parse', 'main']);
  /** @type {string[]} */
  const ids = [];
  for (const name of names) {
    git(source, ['switch', '-qc', name, base]);
    await commit(name);
    const head = git(source, ['rev-parse', 'HEAD']);
    const job = await services.queue.enqueue(
      { project: p.id, title: name, prompt: 'x' },
      by
    );
    const evidence = { baseCommit: base, pushed: true, mergeBranch: name };
    await finish('Done', { ...evidence, commit: head });
    const queued = await services.queue.enqueue(
      {
        project: p.id,
        title: 'review',
        prompt: 'x',
        kind: 'review',
        parentId: job.id,
      },
      { by: 'person:operator' }
    );
    await asDaemonReview(h.store, queued.id);
    await finish('APPROVED', { baseCommit: head });
    await control(ctx, { action: 'add', id: job.id }, 'owner', true);
    ids.push(job.id);
  }
  git(source, ['switch', '-q', 'main']);
  await commit('target');
  // The landing updates the branch this fixture has checked out.
  git(source, ['config', 'receive.denyCurrentBranch', 'ignore']);
  await executor.start();
  /** Advance the queue until its entries reach one state.
   * @param {string} state - Expected state
   * @param {string[]} [rows] - Entries
   * @returns {Promise<(Entry | undefined)[]>}
   */
  async function until(state, rows = ids) {
    for (let i = 0; i < 40; i++) {
      await processProject(ctx, p);
      const lane = await readLane(ctx, p);
      const entries = rows.map(id => lane.entries.find(e => e.id === id));
      if (entries.every(e => e?.state === state)) {
        return entries;
      }
      assert.ok(
        !lane.paused && !lane.entries.some(e => e.state === 'failed'),
        JSON.stringify(lane.entries.map(e => e.reason))
      );
      const active = await h.store.all(
        "SELECT id FROM jobs WHERE state IN ('queued','leased','running')"
      );
      for (const row of active) {
        await waitForState(services, row.id, [
          'succeeded',
          'failed',
          'parked',
          'cancelled',
        ]);
      }
    }
    return assert.fail(`No entry reached ${state}`);
  }
  return { ...h, source, ids, until, p, ctx };
}

it('integrates, checks and lands a batch with a real executor', async t => {
  const { source, until, store } = await fixture(
    t,
    {
      batchSize: 3,
      batchWaitSeconds: 0,
      checks: [['test', '-f', 'target']],
    },
    ['a', 'b', 'c']
  );
  const entries = await until('landed');
  assert.equal(git(source, ['rev-parse', 'main']), entries.at(-1)?.candidate);
  assert.deepEqual(
    git(source, ['log', '--reverse', '--format=%s', 'main']).split('\n'),
    ['init', 'target', 'a', 'b', 'c']
  );
  // Each check job says what it tested, and the primary keeps that.
  const checks = await store.all(
    "SELECT metadata FROM jobs WHERE created_by='merge-queue' AND title LIKE 'Check %'"
  );
  assert.ok(checks.length);
  for (const { metadata } of checks) {
    assert.match(JSON.parse(metadata).testedContent, /^[a-f0-9]{64}$/);
  }
});

it('starts an integration queued before the upgrade at its base', async t => {
  await using services = await createTestServices();
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true }));
  const base = git(source, ['rev-parse', 'main']);
  git(source, ['commit', '-q', '--allow-empty', '-m', 'reviewed']);
  const head = git(source, ['rev-parse', 'HEAD']);
  const manager = createWorkspaceManager({
    paths: services.paths,
    env: gitEnv({ PATH: process.env.PATH ?? '', HOME: services.paths.home }),
    log: createLogger({ level: 'silent' }),
  });
  const project = /** @type {Project} */ ({
    id: 'p',
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const job = /** @type {Job} */ (
    /** @type {unknown} */ ({
      id: 'j_old',
      mode: 'rw',
      kind: 'agent',
      createdBy: 'merge-queue',
      branch: null,
      baseRef: base,
      metadata: { mergeHead: head, fixOf: 'j_work', fixCommit: head },
    })
  );
  const { cwd, baseCommit, branch } = await manager.prepare(job, project);
  assert.equal(baseCommit, base);
  assert.equal(git(cwd, ['rev-parse', 'HEAD']), base);
  // Another attempt keeps the worktree, which never held the reviewed head.
  const again = await manager.prepare({ ...job, branch }, project);
  assert.equal(again.cwd, cwd);
  assert.equal(again.baseCommit, base);
});

it('publishes a check repair as one commit on the tested base', async t => {
  // Fails on the candidate and passes once the agent has committed.
  const check = ['sh', '-c', 'test "$(git log -1 --format=%s)" != bad'];
  const { source, ids, until, services, agentEnv, p, ctx } = await fixture(
    t,
    { gateRepairAttempts: 1, checks: [check] },
    ['bad'],
    'echo repaired > fix'
  );
  await agentEnv({ FAKE_AGENT_COMMIT: 'my repair' });
  const [entry] = await until('repairing');
  const job = await waitForState(services, String(entry?.gate?.job), [
    'succeeded',
    'failed',
  ]);
  assert.equal(job.state, 'succeeded', job.error ?? '');
  const { metadata } = job;
  assert.equal(metadata.gitError, null);
  assert.equal(metadata.pushed, true);
  assert.equal(metadata.commits, 1);
  assert.equal(metadata.baseCommit, git(source, ['rev-parse', 'main']));
  const commit = String(metadata.commit);
  assert.equal(git(source, ['rev-parse', `${commit}^`]), metadata.baseCommit);
  assert.equal(git(source, ['show', `${commit}:fix`]), 'repaired');
  // The approved message stays, whatever the agent wrote.
  assert.equal(git(source, ['log', '-1', '--format=%s', commit]), 'bad');
  assert.equal(
    git(source, ['rev-parse', `vespiary/${job.id}`]),
    metadata.commit
  );
  await processProject(ctx, p);
  const lane = await readLane(ctx, p);
  const reviewing = lane.entries.find(e => e.id === ids[0]);
  assert.equal(reviewing?.gate?.stage, 'reviewing', reviewing?.reason);
  const review = await services.jobs.get(String(reviewing?.gate?.review));
  assert.equal(review.mode, 'ro');
  assert.equal(review.metadata.reviewCommit, commit);
  // Let the reviewer end before the fixture goes away.
  await waitForState(services, review.id, ['succeeded', 'failed', 'parked']);
});

it('tries a check again whose process was killed, without a fix', async t => {
  const policy = { checks: [['sleep', '1']], queueFixOnFailure: true };
  const f = await fixture(t, policy, ['a']);
  const { ctx, p, services, paths, clock, until, ids } = f;
  const [before] = await until('checking');
  const check = String(before?.checks?.at(-1));
  /** @type {number|undefined} */
  let pid;
  await waitUntil(
    async () => {
      const info = await readJson(paths.job(check).pidfile, null);
      pid = info?.pid;
      return pid !== undefined;
    },
    { what: 'the process of the check' }
  );
  process.kill(Number(pid), 'SIGKILL');
  await waitForState(services, check, ['parked']);
  for (const id of before?.checks ?? []) {
    await waitForState(services, id, ['succeeded', 'parked']);
  }
  await processProject(ctx, p);
  const lane = await readLane(ctx, p);
  const e = lane.entries.find(row => row.id === ids[0]);
  assert.equal(e?.state, 'waiting', e?.reason);
  assert.match(String(e.reason), /ended without a result\. Retrying\.$/);
  clock.advance(60_000);
  const [after] = await until('landed');
  assert.equal(after?.fix, undefined);
});
