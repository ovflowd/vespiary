import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { commitMessage } from '#executor/finalize.mjs';
import { gitEnv } from '#executor/git.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { fastForward } from '../fast-forward.mjs';
import { requestLand, setStanding, standingList, sweepLand } from '../land.mjs';

it('uses valid messages and adds trailers even on fallback', async () => {
  await using t = await createTestServices();
  const messagePath = join(t.paths.home, 'message');
  const input = {
    messagePath,
    job: { id: 'j', title: 'Fallback', provider: 'codex' },
    model: 'model',
    trailers: { 'Assisted-by': '{provider}/{model}' },
  };
  const tail = '\n\nVespiary-Job: j\nAssisted-by: codex/model';
  for (const value of [
    null,
    '',
    '\nBody',
    'x'.repeat(101),
    'Subject\n\nBody',
  ]) {
    if (value !== null) {
      await writeFile(messagePath, value);
    }
    const message = await commitMessage(input);
    assert.equal(
      message,
      `${value?.startsWith('Subject') ? value : 'Fallback'}${tail}`
    );
  }
});

/** Builds a pushed topic and an independent branch.
 * @param {string} home - Test home
 * @returns {Promise<{source:string,head:string,old:string,remote:string}>} Fixture
 */
const repo = async home => {
  const src = await createSourceRepo();
  try {
    const old = git(src, ['rev-parse', 'HEAD']);
    git(src, ['branch', 'topic']);
    git(src, ['switch', '-q', 'topic']);
    git(src, ['commit', '--allow-empty', '-m', 'work']);
    const head = git(src, ['rev-parse', 'HEAD']);
    git(src, ['switch', '-q', '-c', 'other', 'main']);
    git(src, ['commit', '--allow-empty', '-m', 'other']);
    const remote = join(home, 'remote');
    git(src, ['clone', '--bare', '--quiet', src, remote]);
    return { source: `file://${remote}`, head, old, remote };
  } finally {
    await rm(src, { recursive: true, force: true });
  }
};

it('rejects divergent, unsigned and unauthorized updates', async () => {
  await using t = await createTestServices();
  const { source, head, old, remote } = await repo(t.paths.home);
  const target = { source, head, branch: 'topic', base: 'main', verify: false };
  const options = async () => {
    const cwd = await mkdtemp(join(t.paths.home, 'git-'));
    return { cwd, env: gitEnv(process.env) };
  };
  const deny = async () => {
    throw new Error(`no approval for ${head}`);
  };
  const first = await options();
  const result = await fastForward(first, { ...target, base: 'other' }, deny);
  assert.equal(result, null);
  const second = await options();
  await assert.rejects(
    fastForward(second, { ...target, verify: true }, deny),
    /Unsigned/
  );
  const third = await options();
  await assert.rejects(fastForward(third, target, deny), /no approval/);
  assert.equal(git(remote, ['rev-parse', 'main']), old);
});

const context = (
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */ t
) =>
  /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      log: createLogger({ level: 'silent' }),
      isLeader: () => true,
      verifyLeader: async () => true,
    })
  );

it('requires a clean review and live consent, then lands and audits the exact head', async () => {
  await using t = await createTestServices();
  const ctx = context(t);
  const { source, head, old, remote } = await repo(t.paths.home);
  const { projects, queue, approvals, jobs, audit } = t.services;
  const project = 'demo';
  await projects.create({
    name: project,
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
  });
  const actor = { by: 'orch' };
  const { id } = await queue.enqueue(
    { project, title: 'topic', prompt: 'work', mode: 'rw', branch: 'topic' },
    actor
  );
  const lease = await queue.lease({ nodeId: 'n' });
  await queue.complete(id, String(lease?.leaseToken), {
    metadata: { pushed: true, commit: head, baseCommit: old },
  });
  /** @param {string} resultSummary - Verdict */
  const review = async resultSummary => {
    t.clock.advance(1);
    const child = await queue.enqueue(
      {
        project,
        title: 'review',
        prompt: 'review',
        parentId: id,
        kind: 'review',
      },
      actor
    );
    const leased = await queue.lease({ nodeId: 'n' });
    await queue.complete(child.id, String(leased?.leaseToken), {
      resultSummary,
      metadata: { baseCommit: head },
    });
  };
  await review('BLOCKER');
  await assert.rejects(requestLand(ctx, id, 'orch', false), /APPROVED/);
  await review('APPROVED');
  await setStanding(ctx, { project, hours: 1, automatic: false }, 'owner');
  await requestLand(ctx, id, 'orch', false);
  t.clock.advance(3600000);
  const grants = await standingList(ctx);
  assert.deepEqual(grants, []);
  await sweepLand(ctx);
  await requestLand(ctx, id, 'orch', false);
  await sweepLand(ctx);
  assert.equal(git(remote, ['rev-parse', 'main']), old);
  const [pending] = await approvals.pending();
  await assert.rejects(
    approvals.decide(pending.id, {
      by: 'token',
      roles: ['owner'],
      approve: true,
      via: 'token',
    }),
    /human/
  );
  await approvals.decide(pending.id, {
    by: 'owner',
    roles: ['owner'],
    approve: true,
    via: 'web',
  });
  await sweepLand(ctx);
  const job = await jobs.get(id);
  assert.equal(job.metadata.landed?.head, head, job.metadata.landStatus);
  assert.equal(git(remote, ['rev-parse', 'main']), head);
  const [entry] = await audit.list({ action: 'job.land' });
  assert.equal(entry.actor, 'owner');
  assert.equal(entry.data.old, old);
  assert.equal(entry.data.new, head);
});

it('lands in finish order and queues a fresh rebase when the base moves', async () => {
  await using t = await createTestServices();
  const ctx = context(t);
  const { source, old, remote } = await repo(t.paths.home);
  const { projects, queue, jobs } = t.services;
  const project = 'demo';
  await projects.create({
    name: project,
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
  });
  await setStanding(ctx, { project, hours: 1, automatic: true }, 'owner');
  const ids = [];
  for (const branch of ['topic', 'other']) {
    t.clock.advance(1);
    const commit = git(remote, ['rev-parse', branch]);
    const actor = { by: 'orch' };
    const { id } = await queue.enqueue(
      { project, title: branch, prompt: 'work', mode: 'rw', branch },
      actor
    );
    ids.push(id);
    const lease = await queue.lease({ nodeId: 'n' });
    await queue.complete(id, String(lease?.leaseToken), {
      metadata: { pushed: true, commit, baseCommit: old },
    });
    const review = await queue.enqueue(
      {
        project,
        title: 'review',
        prompt: 'review',
        kind: 'review',
        parentId: id,
      },
      actor
    );
    assert.equal(review.baseRef, branch);
    const reviewer = await queue.lease({ nodeId: 'n' });
    await queue.complete(review.id, String(reviewer?.leaseToken), {
      resultText: 'APPROVED',
      metadata: { baseCommit: commit },
    });
  }
  await sweepLand(ctx);
  assert.equal(
    git(remote, ['rev-parse', 'main']),
    git(remote, ['rev-parse', 'topic'])
  );
  await sweepLand(ctx);
  const second = await jobs.get(ids[1]);
  assert.ok(second.metadata.rebaseJob, second.metadata.landStatus);
  const next = await jobs.get(second.metadata.rebaseJob);
  assert.equal(next.parentId, second.id);
  assert.equal(next.baseRef, 'main');
  await setStanding(ctx, { project, hours: 0, automatic: false }, 'owner');
  const grants = await standingList(ctx);
  assert.deepEqual(grants, []);
});
