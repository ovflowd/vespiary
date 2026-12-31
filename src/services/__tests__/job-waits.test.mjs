import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { dispatchChatCommand } from '#messaging/commands.mjs';
import { markFollowupFix } from '#services/queue/followup-dependency.mjs';
import {
  addWait,
  openWaits,
  SENTINEL,
  waitsOf,
} from '#services/queue/job-waits.mjs';
import { createTransactor } from '#services/transactor.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect } from '#test/mcp-client.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { printJob } from '../../cli/jobs.mjs';
import { createMcpModule } from '../../mcp/index.mjs';

/** @import { TestDaemon, TestServices } from '#test/types.d.ts' */
/** @import { Services } from '../types.d.ts' */

const orchestrator = { by: 'token:orchestrator' };
const owner = { by: 'Olga', via: 'socket', roles: ['owner'] };
const RUNNER_REFUSAL = /waits for a human to approve a remote runner's work/;

/**
 * @param {TestServices} t - The services
 * @returns {Parameters<typeof addWait>[0]} What the waits work on
 */
const waitDeps = t =>
  /** @type {any} */ ({
    store: t.store,
    clock: t.clock,
    tx: createTransactor(/** @type {any} */ (t)),
  });

/**
 * @param {Services} services - The services
 * @param {string} title - The job
 * @returns {ReturnType<Services['runners']['holdJob']>} A held job
 */
const hold = (services, title) =>
  services.runners.holdJob(
    { project: 'demo', title, prompt: 'do' },
    orchestrator,
    { requestIds: ['rq_one'], timeoutSec: 600 }
  );

/**
 * @param {Services} services - The services
 * @param {string} jobId - The job it is for
 * @param {string} [kind] - The kind of approval
 * @returns {ReturnType<Services['approvals']['create']>} Another approval
 */
const approvalFor = (services, jobId, kind = 'runner.job') =>
  services.approvals.create(
    {
      kind,
      summary: `Another yes for ${jobId} (${kind})`,
      detail: { jobId },
      requestedBy: 'orchestrator',
      jobId,
      timeoutSec: 600,
    },
    { system: true }
  );

/**
 * A held job that waits for a second runner approval too.
 *
 * @param {TestServices} t - The services
 * @returns {Promise<Awaited<ReturnType<typeof hold>> &
 * { second: string, secondId: string }>} The job and both approvals
 */
const heldTwice = async t => {
  const first = await hold(t.services, 'twice');
  const second = await approvalFor(t.services, first.job.id);
  await addWait(waitDeps(t), first.job.id, {
    kind: 'runner',
    ref: second.id,
    requestIds: ['rq_two'],
  });

  return { ...first, second: second.ref, secondId: second.id };
};

/**
 * @param {TestServices} t - The services
 * @param {string} ref - The approval
 * @param {boolean} [approve] - Yes or no
 * @returns {ReturnType<Services['runners']['settleHeldJobs']>} What the sweep
 * did then
 */
const answer = async (t, ref, approve = true) => {
  await t.services.approvals.decide(ref, { ...owner, approve });

  return t.services.runners.settleHeldJobs();
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @returns {Promise<any>} Its row
 */
const rowOf = async (t, id) =>
  t.store.get(
    'SELECT state, followup_wait_for, metadata FROM jobs WHERE id = ?',
    [id]
  );

/**
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @returns {Promise<any>} Its metadata
 */
const metadataOf = async (t, id) => {
  const job = await t.services.jobs.get(id);

  return job.metadata;
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @returns {Promise<string[]>} The approvals its open rows name
 */
const openRefs = async (t, id) => {
  const waits = await openWaits(t.store, [id]);

  return (waits.get(id) ?? []).map(wait => String(wait.ref ?? wait.id));
};

/**
 * @param {TestServices} t - The services
 * @returns {ReturnType<Services['queue']['lease']>} What a node gets
 */
const lease = t => t.services.queue.lease({ nodeId: 'n1' });

/**
 * What an older member's release writes: the mirror and the state, no row.
 *
 * @param {TestServices} t - The services
 * @param {string} id - The job
 */
const olderReleases = async (t, id) => {
  const metadata = await metadataOf(t, id);
  await t.store.run(
    "UPDATE jobs SET state = 'queued', metadata = ? WHERE id = ?",
    [
      JSON.stringify({
        ...metadata,
        runnerHold: { ...metadata.runnerHold, released: true },
      }),
      id,
    ]
  );
};

for (const driver of DRIVERS) {
  describe(`what a job waits for (${driver})`, () => {
    /** @type {TestServices} */
    let t;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      await createProject(t.services);
    });
    afterEach(() => t.cleanup());

    it('queues a held job once its approval is given', async () => {
      const { job, approvalRef } = await hold(t.services, 'one');

      assert.equal(job.state, 'parked');
      assert.equal(job.metadata.parkReason, 'approval');
      assert.deepEqual(
        job.waits?.map(wait => [wait.kind, wait.ref, wait.state]),
        [['runner', approvalRef, 'pending']]
      );
      const one = await rowOf(t, job.id);
      assert.equal(one.followup_wait_for, null, 'one runner wait: no sentinel');

      const outcome = await answer(t, approvalRef);
      assert.deepEqual(outcome.released, [job.id]);
      const later = await t.services.jobs.get(job.id);
      assert.equal(later.state, 'queued');
      assert.equal(later.metadata.parkReason, undefined);
      assert.equal(later.metadata.runnerHold.released, true);
      assert.equal(later.waits, undefined);
      const none = await rowOf(t, job.id);
      assert.equal(none.followup_wait_for, null, 'no wait: no sentinel');
      const leased = await lease(t);
      assert.equal(leased?.id, job.id);
    });

    it('frees nothing by the yes to an approval of another job or kind', async () => {
      const mine = await hold(t.services, 'mine');
      const other = await t.services.queue.enqueue(
        { project: 'demo', title: 'other', prompt: 'do' },
        orchestrator
      );
      const theirs = await approvalFor(t.services, other.id);
      const gate = await approvalFor(t.services, mine.job.id, 'gate');

      for (const approval of [theirs, gate]) {
        // A hold that was copied, or that an older member wrote.
        await t.store.run('DELETE FROM job_waits WHERE job_id = ?', [
          mine.job.id,
        ]);
        await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
          JSON.stringify({
            ...mine.job.metadata,
            runnerHold: { approvalId: approval.id, released: false },
          }),
          mine.job.id,
        ]);
        const outcome = await answer(t, approval.ref);
        assert.deepEqual(outcome, { released: [], cancelled: [] });
        const later = await rowOf(t, mine.job.id);
        assert.equal(later.state, 'parked');
        const left = await openRefs(t, mine.job.id);
        assert.deepEqual(left, [approval.ref]);
      }
    });

    it('leases no waiting job, also not a signed candidate', async () => {
      await t.services.projects.create({
        name: 'web',
        sourceKind: 'git',
        source: 'https://example.test/acme/web.git',
      });
      const job = await t.services.queue.enqueue(
        {
          project: 'web',
          title: 'candidate',
          prompt: 'p',
          mode: 'rw',
          nodeAffinity: 'n1',
          metadata: {
            deterministic: true,
            requireSignature: true,
            mergeHead: 'a'.repeat(40),
          },
        },
        { by: 'merge-queue' }
      );
      await t.services.queue.park(job.id, { by: 'admin' });
      const approval = await approvalFor(t.services, job.id);
      await addWait(waitDeps(t), job.id, { kind: 'runner', ref: approval.id });
      await t.store.run("UPDATE jobs SET state = 'queued' WHERE id = ?", [
        job.id,
      ]);

      const signed = await t.services.queue.lease({
        nodeId: 'n1',
        capacity: 0,
      });
      assert.equal(signed, null);
      const plain = await lease(t);
      assert.equal(plain, null);
    });

    it('goes on to the other jobs when one cannot be queued', async () => {
      const broken = await hold(t.services, 'broken');
      const fine = await hold(t.services, 'fine');
      const metadata = await metadataOf(t, broken.job.id);
      // A run that only proved a check rule is never queued again.
      await t.store.run(
        "UPDATE jobs SET created_by = 'merge-queue', mode = 'ro', metadata = ? WHERE id = ?",
        [
          JSON.stringify({
            ...metadata,
            ruleProof: { rule: 'x' },
            checks: ['npm test'],
          }),
          broken.job.id,
        ]
      );
      for (const ref of [broken.approvalRef, fine.approvalRef]) {
        await t.services.approvals.decide(ref, { ...owner, approve: true });
      }

      const outcome = await t.services.runners.settleHeldJobs();
      assert.deepEqual(outcome.released, [fine.job.id]);
      const left = await openRefs(t, broken.job.id);
      assert.deepEqual(left, [broken.approvalRef], 'rolled back as a whole');
    });

    it('keeps a job with two waits until both are answered', async () => {
      const { job, approvalRef, second } = await heldTwice(t);
      const earlier = await rowOf(t, job.id);
      assert.equal(earlier.followup_wait_for, SENTINEL);

      const half = await answer(t, second);
      assert.deepEqual(half.released, []);
      const between = await rowOf(t, job.id);
      assert.equal(between.state, 'parked');
      assert.equal(between.followup_wait_for, null);
      const none = await lease(t);
      assert.equal(none, null);

      const whole = await answer(t, approvalRef);
      assert.deepEqual(whole.released, [job.id]);
    });

    it('cancels a job on one no and keeps it from coming back', async () => {
      const { job, second } = await heldTwice(t);

      const outcome = await answer(t, second, false);
      assert.deepEqual(outcome.cancelled, [job.id]);
      const by = orchestrator;
      for (const again of [
        () => t.services.queue.resume(job.id, by),
        () => t.services.queue.retry(job.id, by),
        () => t.services.queue.rerunInput(job.id),
        () => t.services.queue.rerun(job.id, by),
      ]) {
        await assert.rejects(again, {
          code: 'E_FORBIDDEN',
          message: /waits for runner approval \w+, runner approval \w+/,
        });
      }
    });

    it('lets an admin release every wait, after which a yes does nothing', async () => {
      const { job, approvalRef, second } = await heldTwice(t);
      await t.services.queue.cancel(job.id, { by: 'admin' });

      await t.services.queue.retry(job.id, { by: 'admin' }, { release: true });
      const later = await rowOf(t, job.id);
      assert.equal(later.state, 'queued');
      assert.equal(later.followup_wait_for, null);
      const closed = await t.store.all(
        'SELECT done_by FROM job_waits WHERE job_id = ? AND done_at IS NOT NULL',
        [job.id]
      );
      assert.deepEqual(
        closed.map(row => row.done_by),
        ['admin', 'admin']
      );
      await t.services.queue.park(job.id, { by: 'admin' });
      for (const ref of [approvalRef, second]) {
        const outcome = await answer(t, ref);
        assert.deepEqual(outcome.released, []);
      }
      const still = await rowOf(t, job.id);
      assert.equal(still.state, 'parked');
    });

    it('holds a job with a wait of an unknown kind, also against an admin', async () => {
      const { job, approvalRef } = await hold(t.services, 'future');
      await t.store.run(
        "INSERT INTO job_waits (job_id, kind, ref, created_at) VALUES (?, 'packages', 'ap_later', ?)",
        [job.id, t.clock.now()]
      );

      await assert.rejects(
        t.services.queue.resume(job.id, { by: 'admin' }, { release: true }),
        {
          code: 'E_FORBIDDEN',
          message: /waits for approval ap_later: decide it/,
        }
      );
      const outcome = await answer(t, approvalRef);
      assert.deepEqual(outcome.released, []);
      const later = await rowOf(t, job.id);
      assert.equal(later.state, 'parked');
      assert.equal(later.followup_wait_for, SENTINEL);
      await t.store.run("UPDATE jobs SET state = 'queued' WHERE id = ?", [
        job.id,
      ]);
      const none = await lease(t);
      assert.equal(none, null);
    });

    it('refuses to add a kind it does not know, or to a job that is not parked', async () => {
      const held = await hold(t.services, 'kinds');
      const job = held.job;
      const queued = await t.services.queue.enqueue(
        { project: 'demo', title: 'queued', prompt: 'do' },
        orchestrator
      );

      await assert.rejects(
        addWait(waitDeps(t), job.id, { kind: 'packages', ref: 'ap_x' }),
        { code: 'E_INVALID' }
      );
      await assert.rejects(
        addWait(waitDeps(t), queued.id, { kind: 'runner', ref: 'ap_x' }),
        { code: 'E_CONFLICT' }
      );
    });

    it('adopts the hold an older member wrote, and refuses it before that', async () => {
      const { job, approvalRef } = await hold(t.services, 'old');
      await t.store.run('DELETE FROM job_waits WHERE job_id = ?', [job.id]);

      const earlier = await t.services.jobs.get(job.id);
      assert.equal(earlier.waits?.length, 1);
      await assert.rejects(
        t.services.queue.resume(job.id, orchestrator),
        RUNNER_REFUSAL
      );

      await t.services.runners.settleHeldJobs();
      const adopted = await openRefs(t, job.id);
      assert.deepEqual(adopted, [approvalRef]);
      const outcome = await answer(t, approvalRef);
      assert.deepEqual(outcome.released, [job.id]);
    });

    it('closes only the wait an older member released, and parks the job again', async () => {
      const { job, second, secondId } = await heldTwice(t);
      await olderReleases(t, job.id);

      await t.services.runners.settleHeldJobs();
      const later = await t.services.jobs.get(job.id);
      assert.equal(later.state, 'parked');
      assert.equal(later.metadata.parkReason, 'approval');
      assert.deepEqual(later.metadata.runnerHold, {
        approvalId: secondId,
        requestIds: ['rq_one', 'rq_two'],
        released: false,
      });
      const left = await openRefs(t, job.id);
      assert.deepEqual(left, [second]);
      const outcome = await answer(t, second);
      assert.deepEqual(outcome.released, [job.id]);
    });

    it('closes the wait an older member released before the job was cancelled', async () => {
      const { job } = await hold(t.services, 'then cancelled');
      await olderReleases(t, job.id);
      await t.services.queue.cancel(job.id, orchestrator);

      // What a member that does not lead runs on its tick.
      await t.services.runners.repairHeldJobs();

      const left = await openRefs(t, job.id);
      assert.deepEqual(left, []);
      const again = await t.services.queue.retry(job.id, orchestrator);
      assert.equal(again.state, 'queued');
    });

    it('reads of the cancelled jobs only one an older member released', async ctx => {
      const denied = await hold(t.services, 'denied');
      await answer(t, denied.approvalRef, false);
      const released = await hold(t.services, 'released');
      await olderReleases(t, released.job.id);
      await t.services.queue.cancel(released.job.id, orchestrator);
      /** @type {string[]} */
      const read = [];
      const all = t.store.all.bind(t.store);
      ctx.mock.method(
        t.store,
        'all',
        async (/** @type {string} */ sql, /** @type {any[]} */ ...params) => {
          const rows = await all(sql, ...params);
          if (sql.includes('FROM job_waits w JOIN jobs j')) {
            read.push(...rows.map(row => String(row.job_id)));
          }
          return rows;
        }
      );

      await t.services.runners.repairHeldJobs();

      assert.deepEqual(read, [released.job.id]);
      const kept = await openRefs(t, denied.job.id);
      assert.deepEqual(kept, [denied.approvalRef]);
    });

    it('parks again a job an older member queued while it waits', async () => {
      const { job, approvalRef } = await hold(t.services, 'queued');
      await t.store.run("UPDATE jobs SET state = 'queued' WHERE id = ?", [
        job.id,
      ]);

      await t.services.runners.settleHeldJobs();
      const later = await rowOf(t, job.id);
      assert.equal(later.state, 'parked');
      const left = await openRefs(t, job.id);
      assert.deepEqual(left, [approvalRef]);
    });

    it('keeps the sentinel when a follow-up loses its root', async () => {
      const root = await t.services.queue.enqueue(
        { project: 'demo', title: 'root', prompt: 'do' },
        orchestrator
      );
      const twice = await heldTwice(t);
      const job = twice.job;

      await markFollowupFix(waitDeps(t), job.id, root.id);
      const bound = await rowOf(t, job.id);
      assert.equal(bound.followup_wait_for, root.id);
      await markFollowupFix(waitDeps(t), job.id);
      const freed = await rowOf(t, job.id);
      assert.equal(freed.followup_wait_for, SENTINEL);
    });

    it('sets the sentinel again when a follow-up is bound to its root', async () => {
      const root = await t.services.queue.enqueue(
        { project: 'demo', title: 'root', prompt: 'do' },
        orchestrator
      );
      const twice = await heldTwice(t);
      const job = twice.job;
      await markFollowupFix(waitDeps(t), job.id, root.id);
      await t.store.run(
        "UPDATE jobs SET state = 'succeeded', branch = 'fix', metadata = ? WHERE id = ?",
        [JSON.stringify({ commit: 'a'.repeat(40), pushed: true }), root.id]
      );
      await t.store.run("UPDATE jobs SET state = 'queued' WHERE id = ?", [
        job.id,
      ]);

      const none = await lease(t);
      assert.equal(none, null);
      const pinned = await rowOf(t, job.id);
      assert.equal(pinned.followup_wait_for, SENTINEL);
      const metadata = await metadataOf(t, job.id);
      assert.equal(metadata.fixCommit, 'a'.repeat(40));
    });

    it('leaves a job a person parked parked after the yes', async () => {
      const job = await t.services.queue.enqueue(
        { project: 'demo', title: 'parked', prompt: 'do' },
        orchestrator
      );
      await t.services.queue.park(job.id, { by: 'admin' });
      const approval = await approvalFor(t.services, job.id);
      await addWait(waitDeps(t), job.id, { kind: 'runner', ref: approval.id });

      const outcome = await answer(t, approval.ref);
      assert.deepEqual(outcome.released, []);
      const later = await t.services.jobs.get(job.id);
      assert.equal(later.state, 'parked');
      assert.equal(later.metadata.parkReason, 'held');
      assert.equal(later.waits, undefined);
      const resumed = await t.services.queue.resume(job.id, orchestrator);
      assert.equal(resumed.state, 'queued');
    });

    it('lists waits with the jobs and drops them with the history', async () => {
      const { job, approvalRef } = await hold(t.services, 'listed');

      const listed = await t.services.jobs.list({});
      assert.equal(listed[0]?.waits?.[0]?.ref, approvalRef);
      const paged = await t.services.jobs.page({});
      assert.equal(paged.jobs[0]?.waits?.[0]?.ref, approvalRef);
      const queue = await t.services.queue.list({ state: 'parked' });
      assert.equal(queue[0]?.waits?.[0]?.ref, approvalRef);

      await t.services.queue.cancel(job.id, { by: 'admin' });
      await t.services.jobs.remove({ ids: [job.id] }, { by: 'admin' });
      const rows = await t.store.all('SELECT * FROM job_waits');
      assert.deepEqual(rows, []);
    });

    it('cancels a held job whose project was removed', async () => {
      const { job, approvalRef } = await hold(t.services, 'gone');
      await t.services.approvals.decide(approvalRef, {
        ...owner,
        approve: true,
      });
      await t.store.run("UPDATE jobs SET project_id = 'p_gone' WHERE id = ?", [
        job.id,
      ]);

      const outcome = await t.services.runners.settleHeldJobs();
      assert.deepEqual(outcome.cancelled, [job.id]);
    });

    it('cancels a held job whose yes does not count', async () => {
      const { job, approvalRef } = await hold(t.services, 'way');
      await t.services.approvals.decide(approvalRef, {
        ...owner,
        approve: true,
      });
      await t.store.run('UPDATE approvals SET answered = ? WHERE ref = ?', [
        JSON.stringify({ how: 'mcp' }),
        approvalRef,
      ]);

      const outcome = await t.services.runners.settleHeldJobs();
      assert.deepEqual(outcome.cancelled, [job.id]);
      const later = await t.services.jobs.get(job.id);
      assert.match(String(later.metadata.cancelled.reason), /way that counts/);
    });
  });
}

describe('every way to queue a waiting job again', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {string} */
  let id;
  /** @type {{ token: string }} */
  let token;

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    await createProject(d.services);
    token = await d.services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    const held = await hold(d.services, 'doors');
    id = held.job.id;
  });
  after(() => d.stop());

  it('refuses over HTTP', async () => {
    /**
     * @param {string} job - The job
     * @param {string} path - The action
     * @returns {Promise<string>} Why the orchestrator was refused
     */
    const refusal = async (job, path) => {
      const response = await d.httpFetch(`/api/v1/jobs/${job}/${path}`, {
        token: token.token,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = await response.text();
      assert.equal(response.status, 403, `${path}: ${body}`);

      return body;
    };
    // Its role may not resume or retry here at all.
    await refusal(id, 'resume');
    await refusal(id, 'retry');
    const again = await refusal(id, 'run-again');
    assert.match(again, RUNNER_REFUSAL);

    const cancelled = await hold(d.services, 'cancelled');
    await d.services.queue.cancel(cancelled.job.id, { by: 'admin' });
    const rerun = await refusal(cancelled.job.id, 'rerun');
    assert.match(rerun, RUNNER_REFUSAL);

    const shown = await d.adminFetch(`/api/v1/jobs/${id}`);
    const job = await shown.json();
    assert.equal(job.waits[0].kind, 'runner');
  });

  it('refuses over MCP', async () => {
    const client = await connect(d.url, token.token);
    try {
      for (const tool of ['queue_resume', 'job_retry', 'job_run_again']) {
        const refused = await call(client, tool, { id });
        assert.equal(refused.isError, true, `${tool}: ${refused.text}`);
        assert.match(refused.text, RUNNER_REFUSAL);
      }
      const read = await call(client, 'job_get', { id });
      assert.match(JSON.stringify(read.data), /"waits"/);
    } finally {
      await client.close();
    }
  });

  it('refuses in a chat and as the option of a decision', async () => {
    const person = await d.services.people.create({
      name: 'Olga',
      roles: ['owner'],
    });
    const chat = async () =>
      dispatchChatCommand(
        {
          services: d.services,
          person,
          platform: 'telegram',
          channelId: 'tg',
          now: Date.now(),
        },
        { name: 'resume', args: [id] }
      );
    const reply = await chat();
    assert.match(String(reply), RUNNER_REFUSAL);

    const decision = await d.services.approvals.createDecision(
      {
        title: 'Run it anyway?',
        context: 'The job waits.',
        options: [
          {
            label: 'Run',
            consequence: 'Queues it.',
            action: { type: 'resume', job: id },
          },
          { label: 'Wait', consequence: 'Keeps it parked.' },
        ],
        default: 'Wait',
        recommendation: 'Wait',
        work_ref: id,
      },
      orchestrator
    );
    await assert.rejects(
      d.services.approvals.decide(decision.ref, {
        ...owner,
        approve: true,
        option: 'Run',
      }),
      RUNNER_REFUSAL
    );
    const job = await d.services.jobs.get(id);
    assert.equal(job.state, 'parked');
  });
});

it('counts a hold without a row, and no placeholder', () => {
  const metadata = { runnerHold: { approvalId: 'ap_1', released: false } };
  assert.equal(waitsOf(metadata, []).length, 1);
  assert.equal(
    waitsOf({ runnerHold: { approvalId: '-', released: false } }, []).length,
    0
  );
});

it('shows what a job waits for in `queue show`', () => {
  /** @type {[string, unknown][]} */
  const printed = [];
  printJob(
    /** @type {any} */ ({
      pairs: (/** @type {[string, unknown][]} */ rows) => printed.push(...rows),
    }),
    {
      id: 'j_one',
      state: 'parked',
      createdAt: 0,
      attempts: 0,
      maxAttempts: 1,
      metadata: {},
      waits: [
        { kind: 'runner', id: 'ap_1', ref: 'A-12', state: 'pending' },
        { kind: 'packages', id: 'ap_2' },
      ],
    },
    new Map()
  );

  assert.deepEqual(
    printed.filter(([name]) => name === 'waits for').map(([, value]) => value),
    ['runner approval A-12 (pending)', 'approval ap_2']
  );
});
