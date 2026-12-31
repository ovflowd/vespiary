import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { fileDecision } from '../landing-decision.mjs';
import { processProject } from '../processor.mjs';
import { grantScope } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { targetOf } from './merge-repo.mjs';
import { asked, entryOf, offer, put } from './orchestrator-approval-lab.mjs';
import {
  activateGrant,
  entriesOf,
  filesAt,
  lab,
  settle,
  shown,
} from './queue-lab.mjs';
import {
  policy,
  repairs,
  script,
  twoConflicts,
  workers,
} from './repair-lab.mjs';

/** @import { StoreDriver, TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

const OWNER = 'person:operator';
const WHY = 'for an issue that anybody may have written.';
const HELD = `Needs you: this work is ${WHY}`;

/** Queue work as Start of a task added from an issue does.
 * @template T
 * @param {Lab} repo - Fixture
 * @param {() => Promise<T>} run - Queues it
 * @returns {Promise<T>} What it gave */
async function fromIssue(repo, run) {
  repo.hooks.issueTask = true;
  try {
    const made = await run();
    return made;
  } finally {
    repo.hooks.issueTask = undefined;
  }
}

/** A task added from an issue, to link jobs to.
 * @param {Lab} repo - Fixture
 * @returns {Promise<string>} Its id */
async function issueTask({ t, p }) {
  const { id } = await t.services.tasks.add(
    { project: p.id, title: 'From outside' },
    { by: 'cli', personId: null, steer: true }
  );
  await t.store.run('UPDATE tasks SET from_issue = 1 WHERE id = ?', [id]);
  return id;
}

/** A queue with standing approval that nobody has given yet.
 * @param {TestServices} t - Services
 * @returns {Promise<Lab>} It */
async function ungranted(t) {
  const repo = await lab(t, { batchWaitSeconds: 0 });
  await control(repo.ctx, { action: 'revoke', id: repo.p.id }, OWNER, true);
  return repo;
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Job that must wait
 * @param {...string} landed - Jobs that must land meanwhile */
async function waits(repo, id, ...landed) {
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    const entry = entries.get(id);
    assert.notEqual(entry?.state, 'landed', 'landed without a person');
    return (
      entry?.state === 'needs decision' &&
      Boolean(entry.decisionRef) &&
      landed.every(other => entries.get(other)?.state === 'landed')
    );
  });
}

/** The row and the request both say why.
 * @param {Lab} repo - Fixture
 * @param {string} id - Waiting job */
async function says(repo, id) {
  const entry = await shown(repo, id);
  assert.equal(entry.grantReason, HELD);
  const context = await asked(repo, id);
  assert.ok(context.startsWith(HELD), context);
}

/** A round that continues a job, reviewed, as anybody would queue it.
 * @param {Lab} repo - Fixture
 * @param {string} parent - Job it continues
 * @returns {Promise<string>} The round */
async function round(repo, parent) {
  const start = await targetOf(repo.t.paths.home, repo.run);
  await repo.work('switch', '-qC', 'round', start);
  await put(repo, { round: 'round\n' });
  await repo.commit('round', {});
  const item = await repo.submit(start, parent);
  await repo.review(item);
  return item.id;
}

/** @param {StoreDriver} driver - Database */
function underGrants(driver) {
  for (const approvalMode of ['standing', 'automatic']) {
    it(`leaves issue work to a person under a ${approvalMode} approval`, async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { approvalMode, batchWaitSeconds: 0 });
      const held = await fromIssue(repo, () =>
        offer(repo, { files: { outside: 'x\n' } })
      );
      const plain = await offer(repo, { files: { plain: 'x\n' } });

      await waits(repo, held.id, plain.id);

      await says(repo, held.id);
      const files = await filesAt(repo, 'main');
      assert.equal(files.includes('outside'), false);
    });
  }

  it('lands it once a person approves it', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { batchWaitSeconds: 0 });
    const { id } = await fromIssue(repo, () => offer(repo));
    await waits(repo, id);
    const { base: expected, candidate } = await entryOf(repo, id);

    await control(
      repo.ctx,
      { action: 'approve', id, expected, candidate },
      OWNER,
      true
    );
    await settle(repo, async () => {
      const entry = await entryOf(repo, id);
      return entry.state === 'landed';
    });

    const entry = await entryOf(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
  });

  it('keeps it out of the waiting work a new approval includes', async () => {
    await using t = await createTestServices({ driver });
    const repo = await ungranted(t);
    const { id } = await fromIssue(repo, () => offer(repo));
    const lane = await readLane(repo.ctx, repo.p);
    const scope = grantScope(lane, true);

    await control(
      repo.ctx,
      { action: 'grant', id: repo.p.id, includeWaiting: true, scope },
      OWNER,
      true
    );

    const { grant } = await readLane(repo.ctx, repo.p);
    assert.deepEqual(grant?.covered, []);
    await waits(repo, id);
  });
}

/** @param {StoreDriver} driver - Database */
function followOnWork(driver) {
  it('holds a round that continues issue work', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { batchWaitSeconds: 0 });
    const first = await fromIssue(repo, () => offer(repo, { review: false }));

    const id = await round(repo, first.id);
    await waits(repo, id);

    await says(repo, id);
  });

  it('holds a check repair of issue work', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { ...policy, batchWaitSeconds: 0 });
    script(repo);
    await fromIssue(repo, () => offer(repo, { files: { bad: 'bad\n' } }));

    await settle(repo, async () => {
      const [repair] = await repairs(repo);
      const entries = await entriesOf(repo);
      const state = entries.get(repair?.id)?.state;
      assert.notEqual(state, 'landed', 'landed without a person');
      return state === 'needs decision';
    });

    const [repair] = await repairs(repo);
    assert.equal(repair.metadata.issueTask, true);
    const entry = await entryOf(repo, repair.id);
    assert.equal(entry.issueTask, true);
    await says(repo, repair.id);
  });

  it('says why where an agent asks in its own words', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { batchWaitSeconds: 0 });
    const { id } = await fromIssue(repo, () => offer(repo));
    await waits(repo, id);
    const { approvals } = t.services;
    const { candidate = '', decisionRef } = await entryOf(repo, id);
    const own = await approvals.get(String(decisionRef));
    await approvals.cancel(own.id, { by: OWNER });
    const action = /** @type {const} */ ({
      type: 'land',
      workItem: id,
      sha: candidate,
    });

    const filed = await fileDecision(
      repo.ctx,
      {
        title: 'Land it',
        context: 'All good.',
        options: [
          { label: 'Land tested commit', consequence: 'Lands.', action },
          { label: 'Keep parked', consequence: 'Waits.' },
        ],
        work_ref: id,
        expires_in: 3600,
        default: 'Keep parked',
      },
      { by: `job:${id}` }
    );

    const { detail } = await approvals.get(filed.ref);
    assert.equal(detail.context, `${HELD} All good.`);
  });
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Conflicting entry
 * @returns {Promise<void>} Once an agent repaired it and it waits or failed */
async function repaired(repo, id) {
  const answers = [['target one\nwork one\n'], ['target two\nwork two\n']];
  for (let i = 0; i < 40; i++) {
    await processProject(repo.ctx, repo.p);
    const { state, decisionRef } = await entryOf(repo, id);
    assert.notEqual(state, 'landed', 'landed without a person');
    if (state === 'failed' || (state === 'needs decision' && decisionRef)) {
      return;
    }
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return 'APPROVED';
      }
      return job.metadata.hunkOnly
        ? JSON.stringify(answers.shift() ?? [])
        : undefined;
    });
  }
  assert.fail('The entry never settled');
}

/** @param {StoreDriver} driver - Database */
function repairedConflicts(driver) {
  const rebased = { checks: [['npm', 'test']], mergeMethod: 'rebase' };

  it('holds issue work whose conflict an agent repaired', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, {
      ...rebased,
      repairModels: ['claude', 'codex'],
      maxRepairAttempts: 1,
    });
    const id = await fromIssue(repo, () => twoConflicts(repo));

    await repaired(repo, id);

    const entry = await entryOf(repo, id);
    assert.equal(entry.state, 'needs decision', entry.reason);
    assert.ok(entry.repair, 'an agent repaired it');
    await says(repo, id);
    const jobs = await workers(repo);
    const marks = jobs.map(job => job.metadata.issueTask);
    assert.deepEqual([...new Set(marks)], [true]);
  });

  it('marks the job that fixes failed issue work', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { ...rebased, conflicts: false });
    const id = await fromIssue(repo, () => twoConflicts(repo));
    await settle(repo, async () => {
      const entry = await entryOf(repo, id);
      return entry.state === 'failed';
    });

    await control(repo.ctx, { action: 'fix', id }, OWNER, true);

    const { fix } = await entryOf(repo, id);
    const job = await t.services.jobs.get(String(fix));
    assert.equal(job.metadata.issueTask, true);
  });
}

/** @param {StoreDriver} driver - Database */
function linkedLater(driver) {
  for (const [title, ran] of /** @type {const} */ ([
    ['queued for landing', false],
    ['built and waiting for its turn', true],
  ])) {
    it(`holds a job linked to such a task while it is ${title}`, async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { batchWaitSeconds: 0 });
      const task = await issueTask(repo);
      const { id } = await offer(repo);
      if (ran) {
        await processProject(repo.ctx, repo.p);
      }

      await t.services.tasks.link(task, { job: id });
      await waits(repo, id);

      const entry = await shown(repo, id);
      const said = `${entry.reason} ${entry.grantReason}`;
      assert.ok(said.includes(WHY), said);
      const context = await asked(repo, id);
      assert.ok(context.includes(WHY), context);
    });
  }

  it('holds a job linked before it joins the queue', async () => {
    await using t = await createTestServices({ driver });
    const repo = await ungranted(t);
    const task = await issueTask(repo);
    const first = await offer(repo, { review: false });
    await t.services.tasks.link(task, { job: first.id });
    await repo.review(first);
    await activateGrant(repo);

    await waits(repo, first.id);

    await says(repo, first.id);
  });

  it('holds a later round of a job linked to such a task', async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { batchWaitSeconds: 0 });
    const task = await issueTask(repo);
    const first = await offer(repo, { review: false });
    await t.services.tasks.link(task, { job: first.id });

    const id = await round(repo, first.id);
    await waits(repo, id);

    await says(repo, id);
  });
}

for (const driver of DRIVERS) {
  describe(`work of a task added from an issue (${driver})`, () => {
    underGrants(driver);
    followOnWork(driver);
    repairedConflicts(driver);
    linkedLater(driver);
  });
}
