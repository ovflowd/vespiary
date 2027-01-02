/** @import { Project } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DAY_MS, MINUTE_MS } from '#core/constants.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fingerprint } from '#services/ci.mjs';
import { knownFindings } from '#services/review/followup-filing.mjs';
import {
  followupOutcomes,
  KEEPER,
  refOf,
} from '#services/review/followup-rules.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { CommitUnknown, StoreAway } from '#store/errors.mjs';
import {
  block,
  by,
  finding,
  finish,
  head,
  inspected,
  next,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @import { RunResult } from '../../store/types.js' */

const all = { projects: null, private: true };
const converge = { convergence: 'converge' };
/**
 * @param {string} symbol - Place
 * @param {Partial<Finding>} [values] - Differences
 * @returns {ReturnType<typeof finding>}
 */
const minor = (symbol, values) =>
  finding({
    class: 'logic',
    severity: 'medium',
    blocking: false,
    location: { ...finding().location, symbol },
    ...values,
  });

/**
 * @param {string} symbol - Place
 * @param {Partial<Finding>} [values] - Differences
 * @returns {ReturnType<typeof finding>}
 */
const outside = (symbol, values) =>
  minor(symbol, { origin: 'out-of-scope', ...values });

/** @param {TestServices} t - Services
 * @param {Finding[]} findings - Last review
 * @param {{branch?:string,commit?:string,prose?:string}} [options] - Work item
 * @returns {Promise<string>}
 */
async function reviewed(
  t,
  findings,
  { branch = 'topic', commit = head, prose = '' } = {}
) {
  const { queue, projects, reviews } = t.services;
  const known = await projects.find('demo');
  let root;
  if (known) {
    root = await queue.enqueue(
      { project: 'demo', title: branch, prompt: 'edit', branch },
      by
    );
    await finish(t, 'done', { commit });
  } else {
    root = await setup(t, converge, branch, {
      checkout: { commit },
      title: branch,
    });
  }
  await reviews.tick();
  await finish(t, `${prose}\n${report(commit, findings)}`, {
    baseCommit: commit,
  });
  await reviews.tick();
  return root.id;
}

/**
 * @param {TestServices} t - Services
 * @param {'person'|'agents'|'checks'} [audience] - Part of the list
 * @returns
 * {Promise<Awaited<ReturnType<TestServices['services']['followups']['list']>>['items']>}
 */
async function listed(t, audience) {
  const { items } = await t.services.followups.list(all, {
    for: audience,
    dismissed: true,
    limit: 100,
  });
  return items.toSorted((a, b) =>
    a.finding.location.symbol.localeCompare(b.finding.location.symbol)
  );
}

/** @param {TestServices} t - Services
 * @param {Parameters<TestServices['services']['followups']['tick']>[0]} [inspect] - Target */
async function pass(t, inspect) {
  t.clock.advance(2 * MINUTE_MS);
  await t.services.followups.tick(inspect);
}

/** @param {TestServices} t - Services
 * @param {string} id - Landed work
 * @returns {Promise<string>}
 */
const land = (t, id) =>
  t.services.audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: 'merge.landed',
    target: id,
  });

/** Review work whose agent read a person's notes.
 * @param {TestServices} t - Services
 * @param {string} person - Whose notes
 * @param {string} branch - Work item
 * @param {Finding[]} findings - Last review
 * @returns {Promise<string>}
 */
async function privately(t, person, branch, findings) {
  const { queue, reviews } = t.services;
  const root = await queue.enqueue(
    { project: 'demo', title: branch, prompt: 'edit', branch },
    by
  );
  await t.store.run('INSERT INTO job_personal_context VALUES (?,?,?)', [
    root.id,
    person,
    1,
  ]);
  await finish(t, 'done', { commit: head });
  await reviews.tick();
  await finish(t, report(head, findings));
  await reviews.tick();
  return root.id;
}

/** Approve work by hand after its loop ended.
 * @param {TestServices} t - Services
 * @param {string} parentId - Its last round */
async function approveByHand(t, parentId) {
  await t.services.queue.enqueue(
    { project: 'demo', title: 'manual', prompt: 'r', kind: 'review', parentId },
    by
  );
  await finish(t, 'APPROVED', {
    baseCommit: head,
    verdict: 'APPROVED',
    reviewedSha: head,
  });
}

/** @param {TestServices} t - Services
 * @param {{id:string,state:string}[]} entries - Merge queue of the project */
async function setQueue(t, entries) {
  const project = await t.services.projects.get('demo');
  await t.services.kv.set('merge.queue', 'lane', {
    project: project.id,
    entries,
  });
}

/** @param {TestServices} t - Services
 * @param {(string|null)[][]} expected - Symbol and closing reason of each record */
async function assertClosed(t, expected) {
  const items = await listed(t);
  assert.deepEqual(
    items.map(item => [
      item.finding.location.symbol,
      item.dismissalReason ? String(item.dismissalReason) : null,
    ]),
    expected
  );
}

it('reads one outcome per follow-up and ignores contradictions', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(12));
  assert.deepEqual(
    [
      ...followupOutcomes(
        [
          `Follow-up ${a} fixed: save.test.mjs`,
          `- **Follow-up ${b} needs a person:** Which limit?`,
          `Follow-up ${c} fixed: yes`,
          `Follow-up ${c} open: no`,
          `Follow-up ${'d'.repeat(8)} fixed: too short`,
          `I think Follow-up ${'e'.repeat(12)} fixed: is wrong`,
        ].join('\n')
      ),
    ],
    [
      [a, { status: 'fixed', detail: 'save.test.mjs' }],
      [b, { status: 'needs a person', detail: 'Which limit?' }],
    ]
  );
});

for (const driver of DRIVERS) {
  /**
   * Services where only a test that means to starts a clean-up, so that no job
   * takes the follow-ups while their closing is looked at.
   *
   * @returns {Promise<TestServices>} The services
   */
  const services = async () => {
    const t = await createTestServices({ driver });
    await t.services.settings.update('swarm', {
      review: { autoCleanUp: false },
    });

    return t;
  };

  it(`files only defects somebody can hit and that the loop leaves (${driver})`, async () => {
    await using t = await services();
    const root = await reviewed(t, [
      minor('a-real'),
      minor('b-low', { severity: 'low' }),
      minor('c-polish', { class: 'ux-polish' }),
      minor('d-tests', { class: 'test-gap', severity: 'high' }),
      minor('e-docs', { class: 'docs' }),
      minor('f-theory', { reachable: 'theoretical' }),
      minor('g-outside', { origin: 'out-of-scope' }),
      minor('h-check', { class: 'failing-check', origin: 'out-of-scope' }),
    ]);
    await assertClosed(t, [
      ['a-real', null],
      ['g-outside', null],
    ]);
    const checks = await listed(t, 'checks');
    assert.deepEqual(
      checks.map(item => item.finding.location.symbol),
      ['h-check']
    );
    // Only a failure that a test report names tells the owner.
    assert.deepEqual(
      t.eventsOf('alert').filter(e => e.data.kind === 'check.known'),
      []
    );
    // Everything else is still in the report.
    const job = await t.services.jobs.get(root);
    assert.equal(job.autopilot?.history?.[0].minors.length, 8);
    assert.equal(
      Object.keys(job.autopilot?.history?.[0].filed ?? {}).length,
      3
    );
  });

  it(`waits for the last round and skips what a later review calls fixed (${driver})`, async () => {
    await using t = await services();
    const stays = minor('stays');
    const goes = minor('goes');
    const other = outside('outside');
    await reviewed(t, [finding(), stays, goes, other]);
    await assertClosed(t, [['outside', null]]);
    const { queue, reviews } = t.services;
    await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
    await reviews.tick();
    const [review] = await queue.list();
    assert.match(review.prompt, new RegExp(`${refOf(stays.id)} logic in`));
    assert.match(review.prompt, new RegExp(refOf(other.id)));
    await finish(
      t,
      `Follow-up ${refOf(goes.id)} fixed: save.mjs\n${report(next, [])}`,
      { baseCommit: next }
    );
    await reviews.tick();
    await assertClosed(t, [
      ['outside', null],
      ['stays', null],
    ]);
  });

  it(`files what an ended loop left once a manual review approves it (${driver})`, async () => {
    await using t = await services();
    const root = await reviewed(t, [finding(), minor('left')]);
    await t.services.reviews.control(root, 'cancel');
    await assertClosed(t, []);
    await approveByHand(t, root);
    await pass(t);
    await assertClosed(t, [['left', null]]);
    await land(t, root);
    await pass(t);
    await assertClosed(t, [['left', null]]);
  });

  it(`keeps what replaced work left while its approval by hand can land (${driver})`, async () => {
    await using t = await services();
    const root = await reviewed(t, [
      finding(),
      minor('left', { class: 'crash-wedge', severity: 'critical' }),
    ]);
    await t.services.reviews.control(root, 'cancel');
    await t.store.run("UPDATE jobs SET review_status='superseded' WHERE id=?", [
      root,
    ]);
    await approveByHand(t, root);
    await setQueue(t, []);
    await pass(t);
    await assertClosed(t, [['left', null]]);
    await setQueue(t, [{ id: root, state: 'removed' }]);
    await pass(t);
    await assertClosed(t, [
      ['left', 'Its work was taken out of the merge queue'],
    ]);
  });

  it(`opens again what it closed too early once the work lands (${driver})`, async () => {
    await using t = await services();
    const item = minor('left', { class: 'data-loss', severity: 'critical' });
    const removed = await reviewed(t, [item]);
    const stopped = await reviewed(t, [minor('stopped')], { branch: 'stop' });
    const dropped = await reviewed(t, [minor('unused')], { branch: 'drop' });
    await t.store.run("UPDATE jobs SET review_status='stopped' WHERE id=?", [
      stopped,
    ]);
    await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [
      dropped,
    ]);
    await setQueue(t, [{ id: removed, state: 'removed' }]);
    await pass(t);
    const none = await t.services.followups.counts(all);
    assert.deepEqual(none, { person: 0, agents: 0 });
    // The owner adds it back and it lands. The other one is merged by hand.
    await setQueue(t, [{ id: removed, state: 'waiting' }]);
    await pass(t);
    await setQueue(t, [{ id: removed, state: 'landed' }]);
    await pass(t, async sites => {
      const byHand = sites.filter(site => site.symbol === 'stopped');
      assert.deepEqual(
        byHand.map(site => site.onTarget),
        [false]
      );
      return new Map(byHand.map(site => [site.id, { landed: true }]));
    });
    await pass(t);
    await assertClosed(t, [
      ['left', null],
      ['stopped', null],
      ['unused', 'Its work was cancelled'],
    ]);
    const counts = await t.services.followups.counts(all);
    assert.deepEqual(counts, { person: 1, agents: 1 });
    // It stops looking after 30 days.
    t.clock.advance(30 * DAY_MS);
    await pass(t);
    await land(t, dropped);
    await pass(t);
    const [, , unused] = await listed(t);
    assert.equal(unused.dismissalReason, 'Its work was cancelled');
  });

  it(`waits for every work item that reported a defect (${driver})`, async () => {
    await using t = await services();
    const item = minor('both', { severity: 'high' });
    const first = await reviewed(t, [item], { branch: 'first' });
    const second = await reviewed(t, [item], { branch: 'second' });
    /**
     * @param {string} id - Work item
     * @returns {Promise<RunResult>}
     */
    const cancel = id =>
      t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [id]);
    await cancel(second);
    await pass(t);
    await assertClosed(t, [['both', null]]);
    await cancel(first);
    await pass(t);
    await assertClosed(t, [['both', 'Its work was cancelled']]);
    await land(t, first);
    await pass(t);
    await assertClosed(t, [['both', null]]);
    const [record] = await listed(t);
    assert.equal(record.reports, 2);
  });

  it(`asks reviewers only about defects their checkout has (${driver})`, async () => {
    await using t = await services();
    const { queue, reviews } = t.services;
    const waiting = minor('only-in-a', { severity: 'high' });
    const shared = outside('on-target');
    const a = await reviewed(t, [waiting, shared], { branch: 'a' });
    const b = await queue.enqueue(
      { project: 'demo', title: 'b', prompt: 'edit', branch: 'b' },
      by
    );
    await finish(t, 'done', { commit: next });
    await reviews.tick();
    const [review] = await queue.list();
    assert.doesNotMatch(review.prompt, new RegExp(refOf(waiting.id)));
    assert.match(review.prompt, new RegExp(`${refOf(shared.id)} logic in`));
    assert.match(review.prompt, /report it as a finding too/);
    t.clock.advance(20 * DAY_MS);
    await finish(
      t,
      [
        `Follow-up ${refOf(waiting.id)} fixed: no such symbol`,
        `Follow-up ${refOf(shared.id)} open: still in feature.mjs`,
        report(next, []),
      ].join('\n'),
      { baseCommit: next }
    );
    await reviews.tick();
    await land(t, b.id);
    await land(t, a);
    await pass(t);
    // Seen again 20 days after it was filed, so 30 days start there.
    t.clock.advance(15 * DAY_MS);
    await pass(t);
    await assertClosed(t, [
      ['on-target', null],
      ['only-in-a', null],
    ]);
    t.clock.advance(15 * DAY_MS);
    await pass(t);
    await assertClosed(t, [
      ['on-target', 'Nobody reported it again for 30 days'],
      ['only-in-a', null],
    ]);
  });

  it(`files a blocker let through with the severity triage gave it (${driver})`, async () => {
    await using t = await services();
    const { reviews, settings } = t.services;
    await settings.update('swarm', { fallbacks: ['claude'] });
    await setup(t, {
      ...converge,
      softLimit: 1,
      autoShipWhenTriaged: true,
    });
    await reviews.tick();
    const item = finding();
    await finish(t, report(head, [item]));
    await reviews.tick();
    await finish(
      t,
      block('vespiary-triage', {
        version: 1,
        inspected,
        head,
        status: 'complete',
        answers: [
          {
            id: item.id,
            severity: 'low',
            reachable: 'theoretical',
            ship: true,
            justification: 'Nobody can reach it.',
          },
        ],
      })
    );
    await reviews.tick();
    const [filed] = await listed(t);
    assert.equal(filed.rule, 'triaged-release');
    assert.equal(filed.finding.severity, 'low');
    assert.equal(filed.needsPerson, null);
    await pass(t);
    await assertClosed(t, [['save', null]]);
  });

  it(`joins nested reports to the original follow-up through landing (${driver})`, async () => {
    await using t = await services();
    const { followups, reviews } = t.services;
    const evidence = {
      suggestion: 'Persist before writing.',
      reproduction: 'Saving an empty draft drops both save.rows and save.cell.',
    };
    const original = outside('save', evidence);
    await reviewed(t, [original]);
    await reviewed(
      t,
      [
        outside('save.rows', {
          severity: 'high',
          ...evidence,
        }),
      ],
      {
        branch: 'again',
      }
    );
    const [item, ...extra] = await listed(t);
    assert.deepEqual(extra, []);
    assert.equal(item.fingerprint, original.id);
    assert.equal(item.reports, 2);
    const { jobId } = await followups.queueJob(all, [item.id], by);
    await t.store.run("UPDATE jobs SET branch='fix' WHERE id=?", [jobId]);
    await finish(t, `Follow-up ${refOf(original.id)} fixed: saved`, {
      commit: next,
    });
    await reviews.tick();
    await finish(t, report(next, []), { baseCommit: next });
    await reviews.tick();
    await reviewed(t, [outside('save.cell', evidence)], { branch: 'another' });
    const page = await followups.groups(all, {
      limit: 10,
      status: 'Job queued',
    });
    assert.deepEqual(page.counts, { 'Job queued': 1 });
    const [held] = page.items;
    assert.equal(held.jobId, jobId);
    assert.equal(held.jobState, 'approved');
    assert.equal(held.reports, 3);
    assert.equal(held.finding.severity, 'high');
    await land(t, jobId);
    await pass(t);
    const closed = await followups.get(all, item.id);
    assert.ok(closed.dismissedAt);
  });

  it(`keeps a fix's own repeat linked until landing, then returns the unresolved case (${driver})`, async () => {
    await using t = await services();
    const { followups, reviews } = t.services;
    const evidence = { reproduction: 'Closing the editor drops the draft.' };
    const original = outside('save', evidence);
    await reviewed(t, [original]);
    const [item] = await listed(t);
    const { jobId } = await followups.queueJob(all, [item.id], by);
    await t.store.run("UPDATE jobs SET branch='fix' WHERE id=?", [jobId]);
    await finish(t, `Follow-up ${refOf(original.id)} fixed: saved`, {
      commit: next,
    });
    await reviews.tick();
    await finish(t, report(next, [outside('save.cell', evidence)]), {
      baseCommit: next,
    });
    await reviews.tick();
    await pass(t);
    const records = await listed(t);
    assert.deepEqual(
      records.map(row => row.jobId),
      [jobId]
    );
    await land(t, jobId);
    await pass(t);
    const open = await followups.list(all, { limit: 10 });
    assert.equal(open.items[0].id, item.id);
  });

  it(`waits for a running fix and uses its branch (${driver})`, async () => {
    await using t = await services();
    const { followups, jobs } = t.services;
    await reviewed(t, [
      outside('save'),
      outside('save.cell', { class: 'data-loss' }),
    ]);
    const [item, other] = await listed(t);
    const { jobId } = await followups.queueJob(all, [item.id], by);
    await t.store.run(
      "UPDATE jobs SET branch='fix', state='running' WHERE id=?",
      [jobId]
    );
    const queued = await followups.queueJob(all, [other.id], by);
    const child = await jobs.get(queued.jobId);
    assert.equal(child.parentId, jobId);
    assert.equal(child.metadata.fixBranch, 'fix');
    const dependency = await t.store.get(
      "SELECT related_id FROM job_relations WHERE job_id=? AND relation='dependsOn'",
      [child.id]
    );
    assert.equal(dependency?.related_id, jobId);
  });

  it(`adds separate cases to a queued fix and continues its reviewed commit (${driver})`, async () => {
    await using t = await services();
    const { followups, jobs, reviews } = t.services;
    await reviewed(t, [
      outside('save'),
      outside('save.cell', {
        suggestion: 'Reject invalid input.',
        reproduction: 'An empty field throws.',
      }),
      outside('save.rows', { class: 'data-loss' }),
      outside('saveAll'),
    ]);
    const [first, second, third, other] = await listed(t);
    const { jobId } = await followups.queueJob(all, [first.id], by);
    const joined = await followups.queueJob(all, [second.id], by, {
      note: 'Keep drafts.',
    });
    assert.equal(joined.jobId, jobId);
    const job = await jobs.get(jobId);
    assert.match(job.prompt, /Keep drafts/);
    assert.match(job.prompt, new RegExp(refOf(second.fingerprint)));
    await t.store.run("UPDATE jobs SET branch='fix' WHERE id=?", [jobId]);
    await finish(t, 'done', { commit: next });
    await reviews.tick();
    await finish(t, report(next, []), { baseCommit: next });
    await reviews.tick();
    const continued = await followups.queueJob(all, [third.id], by);
    const child = await jobs.get(continued.jobId);
    assert.equal(child.parentId, jobId);
    assert.equal(child.metadata.fixCommit, next);
    const independent = await followups.queueJob(all, [other.id], by);
    const separate = await jobs.get(independent.jobId);
    assert.equal(separate.parentId, null);
  });

  it(`leaves a waiting fix alone unless its own caller adds to it (${driver})`, async () => {
    await using t = await services();
    const { followups, people, queue } = t.services;
    const person = await people.create({ name: 'Ada', roles: ['owner'] });
    const ada = { by: `person:${person.id}`, personId: person.id };
    await reviewed(t, [outside('save'), outside('save.cell')]);
    const [first, second] = await listed(t);
    const { jobId } = await followups.queueJob(all, [first.id], ada);
    for (const actor of [
      { by: 'person:p_other', personId: 'p_other' },
      { ...ada, tokenId: 't_program' },
      { by: 'cli' },
    ]) {
      await assert.rejects(
        followups.queueJob(all, [second.id], actor),
        /no branch yet/
      );
    }
    const joined = await followups.queueJob(all, [second.id], ada, {
      append: true,
      enqueue: queue.enqueue,
    });
    assert.equal(joined.jobId, jobId);
  });

  for (const [field, first, second] of /** @type {const} */ ([
    ['suggestion', 'save.rows', 'save.cell'],
    ['reproduction', 'save.rows', 'save.cell'],
    ['suggestion', 'save.rowId', 'save.rowID'],
  ])) {
    it(`keeps ${first} and ${second} distinct when ${field} names the field (${driver})`, async () => {
      await using t = await services();
      const names = [first, second];
      const evidence = {
        suggestion: 'Validate values before writing.',
        reproduction: 'Saving an empty value corrupts the draft.',
      };
      await reviewed(
        t,
        names.map(symbol =>
          outside(symbol, {
            ...evidence,
            [field]: `Validate ${symbol} before writing.`,
          })
        )
      );
      const cards = await listed(t);
      assert.deepEqual(
        cards.map(card => card.finding.location.symbol).toSorted(),
        names.toSorted()
      );
    });
  }

  for (const [mode, first, second] of /** @type {const} */ ([
    ['one review', 'save.rows', 'save.cell'],
    ['one review', 'save', 'save.cell'],
    ['separate reviews', 'save.rows', 'save.cell'],
    ['established alias', 'save', 'save.cell'],
  ])) {
    it(`keeps ${first} and ${second} distinct with generic evidence in ${mode} (${driver})`, async () => {
      await using t = await services();
      const evidence = {
        suggestion: 'Validate the value before saving.',
        reproduction: 'Submit an empty value and press Save.',
      };
      const a = outside(first, evidence);
      const b = outside(second, evidence);
      if (mode !== 'one review') {
        await reviewed(t, [a]);
        await reviewed(t, [b], { branch: 'second' });
      }
      if (mode !== 'separate reviews') {
        await reviewed(t, [b, a], { branch: 'both' });
      }
      const cards = await listed(t);
      assert.deepEqual(
        cards.map(card => card.fingerprint).toSorted(),
        [a.id, b.id].toSorted()
      );
    });
  }

  for (const visibility of ['private', 'shared']) {
    it(`keeps the series wording and canonical ID when the newest report is ${visibility} (${driver})`, async () => {
      await using t = await services();
      const { jobs, projects } = t.services;
      const evidence = {
        suggestion: 'Keep the earlier wording.',
        reproduction: 'Saving an empty draft drops its contents.',
      };
      const canonical = outside('save', evidence);
      const own = minor('save.cell', evidence);
      await reviewed(t, [canonical]);
      const rootId = await reviewed(t, [own], { branch: 'own' });
      const [card] = await listed(t);
      assert.equal(card.fingerprint, canonical.id);
      assert.equal(card.finding.id, own.id);
      const changed = outside('save', {
        suggestion: 'Use the other job wording.',
      });
      if (visibility === 'private') {
        // Both reporters are private so the registry can retain the newer wording.
        await t.store.run(
          'UPDATE review_followups SET private_context=1 WHERE id=?',
          [card.id]
        );
        await t.store.run('INSERT INTO job_personal_context VALUES (?,?,?)', [
          rootId,
          'first-person',
          1,
        ]);
        await privately(t, 'second-person', 'newest', [changed]);
      } else {
        await reviewed(t, [changed], { branch: 'newest' });
      }
      const [updated] = await listed(t);
      assert.equal(updated.finding.suggestion, changed.suggestion);
      const row = await t.store.get('SELECT review_data FROM jobs WHERE id=?', [
        rootId,
      ]);
      const root = await jobs.get(rootId);
      const project = await projects.get('demo');
      const data = fromJson(row?.review_data, {});
      const prompt = await knownFindings({
        deps: { store: t.store },
        root,
        project,
        data,
      });
      assert.match(
        prompt ?? '',
        new RegExp(`${refOf(canonical.id)}.*Keep the earlier wording`)
      );
      assert.doesNotMatch(prompt ?? '', /Use the other job wording/);
    });
  }

  for (const [disposition, source] of [
    ['open', 'same source'],
    ['dismissed', 'same source'],
    ['exported', 'same source'],
    ['dismissed', 'new source'],
    ['exported', 'new source'],
  ]) {
    it(`resolves the save.cell alias after a rewrite with ${disposition}, ${source} (${driver})`, async () => {
      await using t = await services();
      const { followups } = t.services;
      const evidence = { reproduction: 'Closing the editor drops the draft.' };
      const original = outside('save', evidence);
      const alias = outside('save.cell', evidence);
      await reviewed(t, [original]);
      const [card] = await listed(t);
      await reviewed(t, [alias], { branch: 'alias' });
      await reviewed(
        t,
        [
          {
            ...original,
            suggestion: 'Write the draft before closing the editor.',
          },
        ],
        { branch: 'rewrite' }
      );
      if (disposition === 'dismissed') {
        await followups.update(all, card.id, 'owner', { reason: 'Accepted' });
      } else if (disposition === 'exported') {
        await followups.update(all, card.id, 'owner', {
          issueUrl: 'https://github.com/example/repo/issues/1',
        });
      }
      const before = await followups.get(all, card.id);
      if (source === 'new source') {
        const { projects } = t.services;
        const project = await projects.get('demo');
        await projects.update(project.id, { source: '/srv/new-demo' });
      }
      await reviewed(t, [alias], { branch: 'repeat' });
      const [after, ...extra] = await listed(t);
      if (source === 'new source') {
        const [fresh] = extra;
        assert.equal(after.id, card.id);
        assert.equal(after.dismissalReason, before.dismissalReason);
        assert.equal(after.issueUrl, before.issueUrl);
        assert.equal(fresh.fingerprint, alias.id);
        assert.equal(fresh.dismissedAt, null);
        assert.equal(fresh.issueUrl, null);
        return;
      }
      assert.deepEqual(extra, []);
      assert.equal(after.id, card.id);
      assert.equal(after.reports, 4);
      assert.equal(after.dismissalReason, before.dismissalReason);
      assert.equal(after.issueUrl, before.issueUrl);
    });
  }

  for (const source of ['same source', 'different source']) {
    it(`resolves a fixed outcome by the save.cell alias only for the ${source} (${driver})`, async () => {
      await using t = await services();
      const evidence = { reproduction: 'Closing the editor drops the draft.' };
      const alias = outside('save.cell', evidence);
      await reviewed(t, [outside('save', evidence)]);
      await reviewed(t, [alias], { branch: 'alias' });
      if (source === 'different source') {
        await t.store.run(
          'UPDATE review_followup_aliases SET source_digest=?',
          [digest('/srv/previous-demo')]
        );
      }
      const fix = await reviewed(t, [], {
        branch: 'fix',
        prose: `Follow-up ${refOf(alias.id)} fixed: draft kept`,
      });
      await land(t, fix);
      await pass(t);
      const [card] = await listed(t);
      assert.equal(Boolean(card.dismissedAt), source === 'same source');
    });
  }

  for (const outcome of ['fixed', 'open']) {
    it(`settles a previously reported card using the later round's ${outcome} verdict (${driver})`, async () => {
      await using t = await services();
      const { reviews } = t.services;
      const item = outside('saveDraft');
      const root = await reviewed(t, [finding(), item]);
      const fix = await finish(t, 'B1 fixed: tests/save.test.mjs', {
        commit: next,
      });
      await reviews.tick();
      await finish(
        t,
        `Follow-up ${refOf(item.id)} ${outcome}: checked saveDraft
${report(next, [])}`,
        { baseCommit: next }
      );
      await reviews.tick();
      await land(t, fix.id);
      await pass(t);
      const [card] = await listed(t);
      assert.equal(Boolean(card.dismissedAt), outcome === 'fixed');
      assert.equal(card.workId, root);
    });
  }

  for (const [outcome, landing] of [
    ['fixed', 'merge queue'],
    ['fixed', 'target inspection'],
    ['fixed', 'target inspection after alert dismissal'],
    ['fixed', 'merged PR with replacement head'],
    ['fixed', 'merged PR at reviewed head'],
    ['fixed', 'legacy merged PR badge'],
    ['open', 'merge queue'],
  ]) {
    it(`tracks a second branch's ${outcome} verdict at ${landing} while the first fix keeps its claim (${driver})`, async () => {
      await using t = await services();
      const { followups, queue, reviews } = t.services;
      const item = outside('save');
      await reviewed(t, [item]);
      const [card] = await listed(t);
      const { jobId } = await followups.queueJob(all, [card.id], by);
      await finish(t, `Follow-up ${refOf(item.id)} fixed: original fix`, {
        commit: next,
      });
      await reviews.tick();
      await finish(t, report(next, []), { baseCommit: next });
      await reviews.tick();
      const feature = await queue.enqueue(
        {
          project: 'demo',
          title: 'second fix',
          prompt: 'edit',
          branch: 'other',
        },
        by
      );
      await finish(t, 'done', { commit: head });
      await reviews.tick();
      const [review] = await queue.list({ state: 'queued' });
      assert.match(review.prompt, new RegExp(refOf(item.id)));
      await finish(
        t,
        `Follow-up ${refOf(item.id)} ${outcome}: checked separately
${report(head, [])}`,
        { baseCommit: head }
      );
      await reviews.tick();
      await pass(t);
      const claimed = await followups.get(all, card.id);
      assert.equal(claimed.jobId, jobId);
      assert.equal(claimed.dismissedAt, null);
      if (landing === 'target inspection after alert dismissal') {
        const { eventsLog } = t.services;
        const alerts = await t.store.all(
          "SELECT id FROM events WHERE subject_id=? AND type='alert'",
          [feature.id]
        );
        assert.ok(alerts.length);
        await eventsLog.dismissAlerts(alerts.map(row => Number(row.id)));
      }
      if (landing.startsWith('target inspection')) {
        await reviews.endFinished(async sites => {
          assert.ok(
            sites.some(site => site.id === feature.id && site.head === head)
          );
          return new Set([feature.id]);
        });
      } else if (landing.includes('merged PR')) {
        const work = await t.services.jobs.get(feature.id);
        await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
          toJson({
            ...work.metadata,
            pullRequest: { number: 12, state: 'open' },
          }),
          feature.id,
        ]);
        const reportedHead = new Map([
          ['merged PR at reviewed head', head],
          ['merged PR with replacement head', next],
        ]).get(landing);
        const changed = await t.services.jobs.recordPullState(feature.id, 12, {
          state: 'merged',
          head: reportedHead,
        });
        assert.equal(changed, true);
        await reviews.endFinished(async () => new Set());
      } else {
        await land(t, feature.id);
      }
      await pass(t);
      const after = await followups.get(all, card.id);
      const closed =
        outcome === 'fixed' &&
        !['merged PR with replacement head', 'legacy merged PR badge'].includes(
          landing
        );
      assert.equal(Boolean(after.dismissedAt), closed);
      if (closed) {
        assert.match(
          after.dismissalReason ?? '',
          /second fix.*checked separately/
        );
      } else if (outcome === 'fixed') {
        assert.equal(after.jobId, jobId);
      }
    });
  }

  it(`never continues a feature branch that a review claimed as a fix (${driver})`, async () => {
    await using t = await services();
    const { followups, jobs } = t.services;
    const original = outside('save.rows');
    await reviewed(t, [original, outside('save.cell', { class: 'data-loss' })]);
    const feature = await reviewed(t, [], {
      branch: 'feature',
      prose: `Follow-up ${refOf(original.id)} fixed: checked separately`,
    });
    const [cell, rows] = await listed(t);
    assert.equal(rows.jobId, feature);
    const queued = await followups.queueJob(all, [cell.id], by);
    const job = await jobs.get(queued.jobId);
    assert.equal(job.parentId, null);
    assert.equal(job.metadata.fixCommit, undefined);
  });

  for (const secondSource of ['save', 'none']) {
    it(`splits a bulk fix with load and ${secondSource} continuation sources (${driver})`, async () => {
      await using t = await services();
      const { followups, jobs } = t.services;
      await reviewed(t, [
        outside('load.a'),
        outside('load.b', { class: 'data-loss' }),
        outside('save.a'),
        outside('save.b', { class: 'data-loss' }),
      ]);
      const [loadA, loadB, saveA, saveB] = await listed(t);
      const { jobId } = await followups.queueJob(all, [loadA.id], by);
      let waiting;
      if (secondSource === 'save') {
        waiting = await followups.queueJob(all, [saveA.id], by);
      }
      const ids = [loadB.id, saveB.id, loadB.id];
      const result = await followups.queueJob(all, ids, by, {
        note: 'Keep both formats.',
      });
      assert.ok('groups' in result);
      assert.equal(result.count, 2);
      const [load, save] = result.groups;
      assert.equal(load.jobId, jobId);
      assert.ok(save.jobId);
      assert.notEqual(save.jobId, jobId);
      if (waiting) {
        assert.equal(save.jobId, waiting.jobId);
      }
      for (const [group, item, other] of /** @type {const} */ ([
        [load, loadB, saveB],
        [save, saveB, loadB],
      ])) {
        assert.deepEqual(group.ids, [item.id]);
        const card = await followups.get(all, item.id);
        assert.equal(card.jobId, group.jobId);
        assert.ok(group.jobId);
        const job = await jobs.get(group.jobId);
        assert.match(job.prompt, /Keep both formats/);
        assert.ok(job.prompt.includes(refOf(item.fingerprint)));
        assert.ok(!job.prompt.includes(refOf(other.fingerprint)));
      }
    });
  }

  for (const [entry, branch] of [
    ['project Clean up', 'ready branch'],
    ['scheduled Clean up', 'ready branch'],
    ['project Clean up', 'no branch yet'],
    ['scheduled Clean up', 'no branch yet'],
  ]) {
    it(`queues one eligible group for ${entry} with load and an independent save (${branch}, ${driver})`, async () => {
      await using t = await services();
      const { followups, jobs, settings } = t.services;
      await reviewed(t, [
        outside('load.a'),
        outside('load.b', { severity: 'high' }),
        outside('save'),
      ]);
      const [a, b, save] = await listed(t);
      const { jobId } = await followups.queueJob(all, [a.id], by);
      if (branch === 'ready branch') {
        await t.store.run(
          "UPDATE jobs SET branch='fix', state='running' WHERE id=?",
          [jobId]
        );
      }
      if (entry === 'project Clean up') {
        await followups.cleanUp(all, 'demo', by);
      } else {
        await settings.update('swarm', { review: { autoCleanUp: true } });
        await pass(t);
      }
      const [group] = await followups.cleanUps(all);
      assert.ok(group?.jobId);
      const job = await jobs.get(group.jobId);
      const continuing = branch === 'ready branch';
      assert.equal(job.parentId, continuing ? jobId : null);
      const chosen = await followups.get(all, (continuing ? b : save).id);
      const waiting = await followups.get(all, (continuing ? save : b).id);
      assert.equal(chosen.jobId, job.id);
      assert.equal(waiting.jobId, null);
    });
  }

  for (const review of ['off', 'convergent']) {
    it(`pins a waiting continuation to the satellite commit with review ${review} (${driver})`, async () => {
      await using t = await services();
      const { followups, jobs, projects, queue, reviews } = t.services;
      await reviewed(t, [
        outside('save.rows'),
        outside('save.cell', { class: 'data-loss' }),
      ]);
      const [cell, rows] = await listed(t);
      if (review === 'off') {
        const project = await projects.get('demo');
        await projects.update(project.id, {
          providerOverrides: { review: { enabled: false } },
        });
      }
      const queued = await followups.queueJob(all, [rows.id], by);
      const first = await queue.lease({ nodeId: 'satellite' });
      assert.equal(first?.id, queued.jobId);
      assert.ok(first);
      await queue.markRunning(first.id, first.leaseToken, { branch: 'fix' });
      const waiting = await followups.queueJob(all, [cell.id], by);
      const pending = await jobs.get(waiting.jobId);
      assert.equal(pending.availableAt, null);
      const beforeCompletion = await queue.lease({ nodeId: 'primary' });
      assert.equal(beforeCompletion, null);
      await queue.complete(first.id, first.leaseToken, {
        metadata: { commit: head, commits: 1, pushed: false },
      });
      const afterCompletion = await queue.lease({ nodeId: 'primary' });
      assert.equal(afterCompletion, null);
      let parent = first.id;
      let commit = head;
      if (review === 'convergent') {
        const tooSoon = await queue.lease({ nodeId: 'satellite' });
        assert.equal(
          tooSoon,
          null,
          'review reserves the branch on its own node too'
        );
        await reviews.tick();
        await finish(
          t,
          report(head, [finding()]),
          { baseCommit: head },
          'satellite'
        );
        await reviews.tick();
        const final = await finish(
          t,
          'B1 fixed: tests/save.test.mjs',
          { commit: next, commits: 1, pushed: false },
          'satellite'
        );
        parent = final.id;
        commit = next;
        await reviews.tick();
        await finish(t, report(next, []), { baseCommit: next }, 'satellite');
        await reviews.tick();
      }
      const afterReview = await queue.lease({ nodeId: 'primary' });
      assert.equal(afterReview, null);
      const child = await queue.lease({ nodeId: 'satellite' });
      assert.equal(child?.id, waiting.jobId);
      assert.equal(child?.parentId, parent);
      assert.equal(child?.metadata.fixCommit, commit);
      assert.equal(child?.nodeAffinity, 'satellite');
      const lineage = await t.store.get(
        "SELECT related_id FROM job_relations WHERE job_id=? AND relation='fixOf'",
        [waiting.jobId]
      );
      assert.equal(lineage?.related_id, parent);
    });
  }

  it(`keeps one record per project, class and place (${driver})`, async () => {
    await using t = await services();
    const { followups } = t.services;
    const item = minor('save', { origin: 'out-of-scope' });
    await reviewed(t, [item]);
    t.clock.advance(DAY_MS);
    const again = { ...item, suggestion: 'Newer words.' };
    const second = await reviewed(t, [again], { branch: 'second' });
    const [record, ...others] = await listed(t);
    assert.deepEqual(others, []);
    assert.equal(record.reports, 2);
    assert.equal(record.workId, second);
    assert.equal(record.finding.suggestion, 'Newer words.');
    assert.equal(record.seenAt - record.createdAt, DAY_MS);

    await followups.update(all, record.id, 'owner', { reason: 'On purpose' });
    await reviewed(t, [item], { branch: 'third' });
    const [dismissed, ...more] = await listed(t);
    assert.deepEqual(more, []);
    assert.equal(dismissed.reports, 3);
    assert.equal(dismissed.dismissalReason, 'On purpose');
  });

  it(`shows a dismissed or exported place again when it gets worse (${driver})`, async () => {
    await using t = await services();
    const { followups } = t.services;
    const accepted = outside('accepted', { class: 'access-control' });
    const exported = outside('exported', { class: 'access-control' });
    await reviewed(t, [accepted, exported]);
    const [first, second] = await listed(t);
    await followups.update(all, first.id, 'owner', { reason: 'Fine' });
    await followups.update(all, second.id, 'owner', {
      issueUrl: 'https://github.com/example/repo/issues/1',
    });
    await reviewed(t, [accepted, exported], { branch: 'same' });
    const same = await followups.counts(all);
    assert.deepEqual(same, { person: 0, agents: 0 });
    const critical = /** @type {const} */ ({
      severity: 'critical',
      suggestion: 'Anyone can read every secret.',
    });
    await reviewed(
      t,
      [
        { ...accepted, ...critical },
        { ...exported, ...critical },
      ],
      { branch: 'worse' }
    );
    const counts = await followups.counts(all);
    assert.deepEqual(counts, { person: 2, agents: 0 });
    const [again] = await listed(t);
    assert.equal(again.finding.suggestion, critical.suggestion);
    assert.equal(again.dismissalReason, null);
  });

  it(`keeps the highest severity any report gave (${driver})`, async () => {
    await using t = await services();
    const item = outside('wedge', { class: 'crash-wedge' });
    await reviewed(t, [{ ...item, severity: 'critical' }]);
    await reviewed(t, [{ ...item, suggestion: 'Newer.' }], { branch: 'two' });
    t.clock.advance(31 * DAY_MS);
    await pass(t);
    const [record] = await listed(t);
    assert.equal(record.dismissalReason, null);
    assert.equal(record.finding.severity, 'critical');
    assert.equal(record.finding.suggestion, 'Newer.');
  });

  it(`keeps personal notes on the private job of a selection (${driver})`, async () => {
    await using t = await services();
    const { people, followups } = t.services;
    const person = await people.create({ name: 'Ada', roles: ['owner'] });
    await reviewed(t, [outside('shared')]);
    await privately(t, person.id, 'private', [outside('hidden')]);
    const items = await listed(t);
    const ids = items.map(item => item.id);
    await assert.rejects(
      followups.queueJob({ projects: null }, ids, by),
      /not found/
    );
    const result = await followups.queueJob(all, ids, by);
    assert.ok('groups' in result);
    assert.equal(result.count, 2);
    const marks = await t.store.all(
      'SELECT job_id,person_id FROM job_personal_context WHERE job_id IN (?,?)',
      result.groups.map(group => String(group.jobId))
    );
    assert.equal(marks.length, 1);
    assert.equal(marks[0].job_id, result.groups[0].jobId);
    assert.equal(marks[0].person_id, person.id);
  });

  it(`never shows the words of a private review on a public record (${driver})`, async () => {
    await using t = await services();
    const { people, followups } = t.services;
    const person = await people.create({ name: 'Ada', roles: ['owner'] });
    const item = minor('save', { origin: 'out-of-scope' });
    const { queue } = t.services;
    await reviewed(t, [item]);
    await privately(t, person.id, 'private', [
      { ...item, suggestion: 'Secret.' },
    ]);
    const [record] = await listed(t);
    assert.equal(record.reports, 2);
    assert.equal(record.finding.suggestion, item.suggestion);
    assert.equal(record.privateContext, false);

    const hidden = minor('hidden', { origin: 'out-of-scope' });
    await privately(t, person.id, 'only', [hidden]);
    const shared = await followups.list({ projects: null }, { limit: 10 });
    assert.equal(shared.items.length, 1);
    const records = await listed(t);
    // A job of its own, with the marker of the review it quotes.
    const queued = await followups.queueJob(
      all,
      records.flatMap(entry => (entry.privateContext ? [entry.id] : [])),
      by
    );
    assert.ok('jobId' in queued);
    const { jobId, count } = queued;
    assert.equal(count, 1);
    const marked = await t.store.get(
      'SELECT person_id FROM job_personal_context WHERE job_id=?',
      [jobId]
    );
    assert.equal(marked?.person_id, person.id);
    await queue.cancel(jobId, by);
    await pass(t);
    const cleanUp = await followups.cleanUp(all, 'demo', by);
    assert.equal(cleanUp.count, 1);

    // The agent read personal notes while it worked on a shared record.
    await t.store.run('INSERT INTO job_personal_context VALUES (?,?,?)', [
      cleanUp.jobId,
      person.id,
      1,
    ]);
    await finish(t, `Follow-up ${refOf(item.id)} already fixed: secret words`, {
      commit: next,
    });
    await pass(t);
    const [, closed] = await listed(t);
    assert.equal(
      closed.dismissalReason,
      'Already fixed. See the report of “Address logic in src/feature.mjs”.'
    );
  });

  it(`gives back what a fix claimed once its review is dismissed (${driver})`, async () => {
    await using t = await services();
    const { followups } = t.services;
    const item = outside('claimed');
    await reviewed(t, [item]);
    const [record] = await listed(t);
    const { jobId } = await followups.queueJob(all, [record.id], by);
    await t.store.run("UPDATE jobs SET branch='fix' WHERE id=?", [jobId]);
    await finish(t, `Follow-up ${refOf(item.id)} fixed: done`, {
      commit: next,
    });
    await pass(t);
    await t.store.run(
      "UPDATE jobs SET review_status='stopped', review_data=? WHERE id=?",
      [JSON.stringify({ history: [], dismissed: true }), jobId]
    );
    await pass(t);
    const [free] = await listed(t);
    assert.equal(free.jobId ?? null, null);
  });

  for (const how of ['waits in the merge queue', 'was approved by hand']) {
    it(`keeps the claim of a dismissed fix that ${how} (${driver})`, async () => {
      await using t = await services();
      const { followups, kv, queue } = t.services;
      const item = outside('claimed');
      await reviewed(t, [item]);
      const [record] = await listed(t);
      const { jobId } = await followups.queueJob(all, [record.id], by);
      await t.store.run("UPDATE jobs SET branch='fix' WHERE id=?", [jobId]);
      await finish(t, `Follow-up ${refOf(item.id)} fixed: done`, {
        commit: next,
      });
      await pass(t);
      await t.store.run(
        "UPDATE jobs SET review_status='stopped', review_data=? WHERE id=?",
        [JSON.stringify({ history: [], dismissed: true }), jobId]
      );
      if (how.includes('queue')) {
        await kv.set('merge.queue', 'lane', {
          entries: [{ id: jobId, state: 'waiting' }],
        });
      } else {
        const review = await queue.enqueue(
          {
            project: 'demo',
            kind: 'review',
            title: 'look again',
            prompt: 'review',
            parentId: jobId,
            mode: 'ro',
          },
          by
        );
        await t.store.run(
          "UPDATE jobs SET state='succeeded', review_root=NULL, metadata=? WHERE id=?",
          [JSON.stringify({ verdict: 'APPROVED' }), review.id]
        );
      }
      await pass(t);
      const [held] = await listed(t);
      assert.equal(held.jobId, jobId);
    });
  }

  it(`drops private words when a record becomes shared (${driver})`, async () => {
    await using t = await services();
    const { people, followups, reviews } = t.services;
    const person = await people.create({ name: 'Ada', roles: ['owner'] });
    const items = [outside('a-queued'), outside('b-dismissed')];
    await reviewed(t, []);
    await privately(t, person.id, 'private', items);
    const [record, other] = await listed(t);
    await followups.update(all, other.id, 'owner', { reason: 'Secret plan' });
    const { jobId } = await followups.queueJob(all, [record.id], by);
    await t.store.run("UPDATE jobs SET branch='fix' WHERE id=?", [jobId]);
    await finish(t, `Follow-up ${refOf(items[0].id)} fixed: Secret words`, {
      commit: next,
    });
    await pass(t);
    const [claimed] = await listed(t);
    assert.equal(claimed.evidence, 'Secret words');
    await reviews.tick();
    await finish(t, report(next, []), { baseCommit: next });
    await reviews.tick();

    await reviewed(t, items, { branch: 'shared' });
    const visible = async () => {
      const page = await followups.list(
        { projects: null },
        { dismissed: true, limit: 10 }
      );
      assert.equal(page.items.length, 2);
      return page.items.map(row => `${row.evidence} ${row.dismissalReason}`);
    };
    const before = await visible();
    assert.doesNotMatch(before.join(), /Secret/);
    await land(t, jobId);
    await pass(t);
    const after = await visible();
    assert.doesNotMatch(after.join(), /Secret/);
    assert.match(after.join(), /Fixed by .* See the report of/);
  });

  it(`never quotes private notes without their marker (${driver})`, async () => {
    await using t = await services();
    const { people, followups, jobs, queue, settings } = t.services;
    const person = await people.create({ name: 'Ada', roles: ['owner'] });
    await reviewed(t, []);
    await privately(t, person.id, 'private', [outside('hidden')]);
    const [record] = await listed(t);
    t.clock.advance(1);
    await jobs.remove({ ids: [record.reviewId, record.workId] }, by);
    await assert.rejects(
      followups.queueJob(all, [record.id], by),
      /quotes work that was deleted/
    );
    await assert.rejects(
      followups.cleanUp(all, 'demo', by),
      /Nothing to clean up/
    );
    await settings.update('swarm', { review: { autoCleanUp: true } });
    await pass(t);
    const waiting = await queue.list({ state: 'queued' });
    assert.deepEqual(waiting, []);
  });

  it(`closes what cannot land and keeps what the target has (${driver})`, async () => {
    await using t = await services();
    const { kv } = t.services;
    const cancelled = await reviewed(t, [
      minor('a-cancelled'),
      minor('b-outside', { origin: 'out-of-scope' }),
    ]);
    const removed = await reviewed(t, [minor('c-removed')], { branch: 'r' });
    const landed = await reviewed(t, [minor('d-landed')], { branch: 'l' });
    const equal = await reviewed(t, [minor('e-equal')], { branch: 'e' });
    const waiting = await reviewed(t, [minor('f-waiting')], { branch: 'w' });
    const stopped = await reviewed(t, [minor('g-stopped')], { branch: 's' });
    await t.store.run("UPDATE jobs SET review_status='stopped' WHERE id=?", [
      stopped,
    ]);
    await t.store.run("UPDATE jobs SET state='cancelled' WHERE id IN (?,?)", [
      cancelled,
      landed,
    ]);
    await land(t, landed);
    await kv.set('merge.queue', 'lane', {
      project: 'p',
      entries: [
        { id: removed, state: 'removed' },
        { id: equal, state: 'landed-equivalent' },
        { id: waiting, state: 'waiting' },
      ],
    });
    await pass(t);
    await assertClosed(t, [
      ['a-cancelled', 'Its work was cancelled'],
      ['b-outside', null],
      ['c-removed', 'Its work was taken out of the merge queue'],
      ['d-landed', null],
      ['e-equal', null],
      ['f-waiting', null],
      ['g-stopped', 'Its review was stopped, so the work never landed'],
    ]);
    const [first] = await listed(t);
    assert.equal(first.dismissedBy, 'vespiary');

    // A new report brings back what the daemon closed.
    await reviewed(t, [minor('a-cancelled')], { branch: 'again' });
    const [back] = await listed(t);
    assert.equal(back.dismissedAt, null);
    assert.equal(back.reports, 2);
  });

  it(`closes what is gone from the target or that nobody saw for 30 days (${driver})`, async () => {
    await using t = await services();
    await reviewed(t, [
      outside('a-gone', { class: 'access-control', severity: 'high' }),
      outside('b-old'),
      outside('c-high', { severity: 'high' }),
      outside('d-security', { class: 'access-control' }),
      outside('e-loss', { class: 'data-loss' }),
      outside('f-upgrade', { class: 'upgrade-break' }),
      outside('g-check', { class: 'failing-check', severity: 'high' }),
    ]);
    const [gone] = await listed(t);
    await pass(t, async sites => {
      assert.ok(sites.every(site => site.onTarget));
      return new Map([
        [gone.id, { gone: 'save.mjs is no longer in the code' }],
      ]);
    });
    t.clock.advance(29 * DAY_MS);
    await pass(t);
    await assertClosed(t, [
      ['a-gone', 'save.mjs is no longer in the code'],
      ...['b-old', 'c-high', 'd-security', 'e-loss', 'f-upgrade'].map(name => [
        name,
        null,
      ]),
    ]);
    t.clock.advance(DAY_MS);
    await pass(t);
    await assertClosed(t, [
      ['a-gone', 'save.mjs is no longer in the code'],
      ['b-old', 'Nobody reported it again for 30 days'],
      ...['c-high', 'd-security', 'e-loss', 'f-upgrade'].map(name => [
        name,
        null,
      ]),
    ]);
    const [check] = await listed(t, 'checks');
    assert.equal(check.dismissalReason, 'Nobody reported it again for 30 days');
  });

  it(`closes known problems once all of CI passes on the branch (${driver})`, async () => {
    await using t = await services();
    const { ci, projects, followups } = t.services;
    const check = outside('check', { class: 'failing-check' });
    await reviewed(t, [check, outside('other')]);
    await t.store.run(
      "UPDATE projects SET source='https://github.com/acme/demo.git', source_kind='git', default_branch='main'"
    );
    const project = await projects.get('demo');
    const { id } = project;
    /**
     * @param {'passing'|'unknown'} state @param {number[]} starts
     * @returns {Promise<string | null | undefined>}
     */
    const observe = async (state, starts) => {
      await ci.schedule(id);
      const watches = await ci.due();
      const watch = watches.find(item => !item.target);
      assert.ok(watch);
      const runs = starts.map((start, i) => ({
        id: i + 1,
        kind: /** @type {const} */ ('workflow'),
        name: `Run ${i}`,
        url: '',
        end: start,
        state: /** @type {const} */ ('passing'),
        failures: [],
        start,
      }));
      const current = { sha: head, state, runs, failures: [] };
      const config = fingerprint(project);
      await ci.save(watch, { config, branch: 'main', current }, null);
      await pass(t);
      const [item] = await listed(t, 'checks');
      return item.dismissalReason;
    };
    const before = t.clock.now() - 1;
    const old = await observe('passing', [before, t.clock.now() + 1]);
    assert.equal(old, null, 'one run is older than the report');
    const after = t.clock.now();
    const partial = await observe('unknown', [after]);
    assert.equal(partial, null, 'nobody knows whether all of it passes');
    const green = await observe('passing', [after, after]);
    assert.equal(green, `CI passes on main at ${head.slice(0, 7)}`);
    const counts = await followups.checks(all);
    assert.equal(counts.get(id), undefined);
    await assertClosed(t, [['other', null]]);

    await reviewed(t, [check], { branch: 'again' });
    const [reported] = await listed(t, 'checks');
    assert.equal(reported.dismissedAt, null, 'it fails after all');
  });

  it(`closes a follow-up once the work its reviewer calls the fix has landed (${driver})`, async () => {
    await using t = await services();
    const item = minor('save', { origin: 'out-of-scope' });
    await reviewed(t, [item]);
    const prose = `Follow-up ${refOf(item.id)} fixed: save() keeps the draft`;
    const dropped = await reviewed(t, [], { branch: 'dropped', prose });
    const [claimed] = await listed(t);
    assert.equal(claimed.jobId, dropped);
    await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [
      dropped,
    ]);
    await pass(t);
    const [released] = await listed(t);
    assert.equal(released.jobId, null);
    const slow = await reviewed(t, [], { branch: 'slow', prose });
    await pass(t);
    const [waiting] = await listed(t);
    assert.equal(waiting.jobId, slow);
    t.clock.advance(30 * DAY_MS);
    await pass(t);
    const [abandoned] = await listed(t);
    assert.deepEqual([abandoned.jobId, abandoned.dismissedAt], [null, null]);
    const fix = await reviewed(t, [], { branch: 'fix', prose });
    await pass(t);
    await assertClosed(t, [['save', null]]);
    await land(t, fix);
    await pass(t);
    await assertClosed(t, [['save', 'Fixed by “fix”. save() keeps the draft']]);
  });

  it(`cleans up related follow-ups in one job and follows each to its end (${driver})`, async () => {
    await using t = await services();
    const { followups, queue, reviews, jobs } = t.services;
    await reviewed(t, [
      ...['a-already', 'b-fixed', 'c-ask', 'd-open', 'e-silent'].map(name =>
        outside(name)
      ),
      outside('z-elsewhere', {
        class: 'draft-loss',
        location: {
          file: 'web/js/page.mjs',
          symbol: 'z-elsewhere',
          component: 'web',
          line: 1,
        },
      }),
    ]);
    const items = await listed(t);
    const [already, fixed, ask, open] = items.map(item =>
      refOf(item.fingerprint)
    );
    const { jobId, count } = await followups.cleanUp(all, 'demo', by);
    assert.equal(count, 5);
    await assert.rejects(followups.cleanUp(all, 'demo', by), /already running/);
    const [overview] = await followups.cleanUps(all);
    assert.deepEqual([overview.open, overview.jobId], [1, jobId]);
    const job = await jobs.get(jobId);
    assert.equal(job.mode, 'rw');
    assert.equal(job.title, 'Clean up 5 follow-ups');
    await t.store.run("UPDATE jobs SET branch='clean-up' WHERE id=?", [jobId]);
    await finish(
      t,
      [
        `Follow-up ${already} already fixed: commit 1234567`,
        `Follow-up ${fixed} fixed: save.test.mjs`,
        `Follow-up ${ask} needs a person: Keep the old format?`,
        `Follow-up ${open} open: needs a larger change`,
      ].join('\n'),
      { commit: next }
    );
    await pass(t);
    const settled = await listed(t);
    assert.deepEqual(
      settled.map(item => [
        item.finding.location.symbol,
        item.jobId === jobId,
        item.dismissalReason,
        item.needsPerson,
        item.tries,
      ]),
      [
        ['a-already', true, 'Already fixed. commit 1234567', null, 0],
        ['b-fixed', true, null, null, 0],
        ['c-ask', false, null, 'An agent asks: Keep the old format?', 1],
        ['d-open', false, null, null, 1],
        ['e-silent', false, null, null, 1],
        ['z-elsewhere', false, null, null, 0],
      ]
    );
    const counts = await followups.counts(all);
    assert.deepEqual(counts, { person: 1, agents: 3 });
    const mine = await listed(t, 'person');
    assert.equal(mine.length, 1);

    await reviews.tick();
    await finish(t, report(next, []), { baseCommit: next });
    await reviews.tick();
    await land(t, jobId);
    await pass(t);
    const [, done] = await listed(t);
    assert.match(String(done.dismissalReason), /Fixed by “Clean up 5/);

    const { jobId: answered } = await followups.queueJob(
      all,
      [mine[0].id],
      by,
      { note: 'Drop it.' }
    );
    const answer = await jobs.get(answered);
    assert.match(answer.prompt, /An agent asked: Keep the old format\?/);
    assert.match(answer.prompt, /Drop it\./);
    await queue.cancel(answered, by);
    await pass(t);
    const after = await followups.counts(all);
    assert.deepEqual(after, { person: 0, agents: 4 });

    // What nobody tried goes first.
    const again = await followups.cleanUp(all, 'demo', by);
    const second = await jobs.get(again.jobId);
    assert.match(second.prompt, /z-elsewhere/);
  });

  it(`asks a person only about serious security, data loss and upgrades (${driver})`, async () => {
    await using t = await services();
    await reviewed(t, [
      minor('a-security', { class: 'access-control', severity: 'high' }),
      minor('b-security', { class: 'access-control' }),
      minor('c-logic', { severity: 'critical' }),
    ]);
    const mine = await listed(t, 'person');
    assert.deepEqual(
      mine.map(item => [item.finding.location.symbol, item.needsPerson]),
      [
        [
          'a-security',
          'A high-severity security problem. Fix it now or accept it.',
        ],
      ]
    );
    const agents = await listed(t, 'agents');
    assert.equal(agents.length, 2);
    const page = await t.services.followups.groups(all, {
      for: 'person',
      limit: 10,
    });
    assert.deepEqual([page.total, page.counts], [1, { Open: 1 }]);
  });

  it(`cleans up by itself unless switched off (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    await reviewed(t, [minor('a', { origin: 'out-of-scope' })]);

    await pass(t);

    const queued = await queue.list({ state: 'queued' });
    const own = queued.filter(job => job.createdBy === 'vespiary');
    assert.equal(own.length, 1);
  });

  it(`cleans up by itself once switched on, once a day and one at a time (${driver})`, async () => {
    await using t = await services();
    const { settings, queue, followups } = t.services;
    await reviewed(t, [
      minor('a', { origin: 'out-of-scope' }),
      minor('b', { origin: 'out-of-scope' }),
    ]);
    const jobs = async () => {
      const queued = await queue.list({ state: 'queued' });
      return queued.filter(job => job.createdBy === 'vespiary');
    };
    await pass(t);
    const none = await jobs();
    assert.deepEqual(none, []);
    await settings.update('swarm', { review: { autoCleanUp: true } });
    await pass(t);
    const [job, ...others] = await jobs();
    assert.deepEqual(others, []);
    await queue.cancel(job.id, by);
    await pass(t);
    const open = await followups.counts(all);
    assert.equal(open.agents, 2);
    const sameDay = await jobs();
    assert.deepEqual(sameDay, []);
    t.clock.advance(DAY_MS);
    const { projects } = t.services;
    const { id } = await projects.get('demo');
    /**
     * @param {boolean} enabled - Whether the project reviews its work
     * @returns {Promise<Project>}
     */
    const review = enabled =>
      projects.update(id, {
        providerOverrides: { review: { ...converge, enabled } },
      });
    await review(false);
    await pass(t);
    const unreviewed = await jobs();
    assert.deepEqual(unreviewed, []);
    await review(true);
    await pass(t);
    const nextDay = await jobs();
    assert.equal(nextDay.length, 1);
    t.clock.advance(DAY_MS);
    await pass(t);
    const stillOne = await jobs();
    assert.equal(stillOne.length, 1);
  });

  it(`holds a queued clean-up of its own while reviews are paused (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { settings, queue } = t.services;
    await reviewed(t, [minor('a', { origin: 'out-of-scope' })]);
    await pass(t);
    const queued = await queue.list({ state: 'queued' });
    const own = queued.find(job => job.createdBy === 'vespiary');
    const { id } = await t.services.projects.get('demo');
    const asked = await queue.enqueue(
      { project: id, title: 'Clean up', prompt: 'x', metadata: own?.metadata },
      by
    );
    /** @returns {Promise<string[]>} The jobs a node gets now */
    const taken = async () => {
      const jobs = [];
      for (let i = 0; i < 2; i++) {
        const job = await queue.lease({ nodeId: 'local' });
        jobs.push(...(job ? [job.id] : []));
      }
      return jobs;
    };
    await settings.update('swarm', { review: { paused: true } });
    const paused = await taken();
    assert.deepEqual(paused, [asked.id], 'only the one a person asked for');
    const { reasons } = await queue.holds([]);
    assert.deepEqual(reasons, { 'review autopilot is paused': 1 });
    await settings.update('swarm', { review: { paused: false } });
    const resumed = await taken();
    assert.deepEqual(resumed, [own?.id]);
  });

  it(`stops after two failed tries at a follow-up and says so once (${driver})`, async () => {
    await using t = await services();
    const { settings, queue, followups } = t.services;
    await reviewed(t, [minor('a', { origin: 'out-of-scope' })]);
    await settings.update('swarm', { review: { autoCleanUp: true } });
    const tried = [];
    for (let day = 0; day < 4; day++) {
      await pass(t);
      const job = await queue.lease({ nodeId: 'primary' });
      if (job) {
        tried.push(job.id);
        await queue.fail(job.id, job.leaseToken, {
          error: 'blocked: gate failing',
          retryable: false,
        });
        await pass(t);
      }
      t.clock.advance(DAY_MS);
    }
    assert.equal(tried.length, 2);
    const [record] = await listed(t, 'person');
    assert.equal(record.tries, 2);
    assert.equal(
      record.needsPerson,
      'Vespiary tried to fix it 2 times and it is still there. Fix it with a note of your own, or dismiss it.'
    );
    const counts = await followups.counts(all);
    assert.deepEqual(counts, { person: 1, agents: 0 });
    await assert.rejects(
      followups.cleanUp(all, 'demo', by),
      /Nothing to clean/
    );

    const told = () =>
      t.eventsOf('alert').filter(({ data }) => data.kind === 'followups.stuck');
    assert.equal(told().length, 1);
    for (const id of tried) {
      assert.match(String(told()[0].data.text), new RegExp(String(id)));
    }

    // A person may still try, which starts nothing else and tells nothing new.
    const { jobId } = await followups.queueJob(all, [record.id], by);
    const job = await queue.lease({ nodeId: 'primary' });
    assert.equal(job?.id, jobId);
    await queue.fail(jobId, String(job?.leaseToken), {
      error: 'no',
      retryable: false,
    });
    await pass(t);
    const [again] = await listed(t, 'person');
    assert.equal(again.tries, 3);
    assert.equal(told().length, 1);
  });

  it(`does not count a fix job that was cancelled before it ran (${driver})`, async () => {
    await using t = await services();
    const { queue, followups } = t.services;
    await reviewed(t, [minor('a', { origin: 'out-of-scope' })]);
    for (let i = 0; i < 3; i++) {
      const { jobId } = await followups.cleanUp(all, 'demo', by);
      await queue.cancel(jobId, by);
      await pass(t);
    }
    const [record] = await listed(t, 'agents');
    assert.deepEqual([record.jobId, record.tries], [null, 0]);
  });

  it(`asks a person when a finding comes back after two landed fixes (${driver})`, async () => {
    await using t = await services();
    const { followups, reviews } = t.services;
    const item = minor('a', { origin: 'out-of-scope' });
    await reviewed(t, [item]);
    for (const round of [1, 2]) {
      const [record] = await listed(t, 'agents');
      const { jobId } = await followups.queueJob(all, [record.id], by);
      await finish(t, `Follow-up ${refOf(item.id)} fixed: save.test.mjs`, {
        commit: next,
      });
      await reviews.tick();
      await finish(t, report(next, []), { baseCommit: next });
      await reviews.tick();
      await land(t, jobId);
      await pass(t);
      const [closed] = await listed(t);
      assert.match(String(closed.dismissalReason), /Fixed by/);
      await reviewed(t, [item], { branch: `again-${round}` });
      const [back] = await listed(t);
      assert.deepEqual([back.dismissedAt, back.tries], [null, round]);
    }
    const [asked] = await listed(t, 'person');
    assert.match(String(asked.needsPerson), /2 times/);
    const told = t
      .eventsOf('alert')
      .filter(({ data }) => data.kind === 'followups.stuck');
    assert.equal(told.length, 1);
  });

  it(`links to the file on every kind of git host (${driver})`, async () => {
    await using t = await services();
    await reviewed(t, [outside('save')]);
    for (const host of [
      'github.com',
      'github.example.com',
      'gitlab.com',
      'gitea.example.com',
    ]) {
      const source = `https://${host}/org/repo.git`;
      await t.store.run("UPDATE projects SET source_kind='git', source=?", [
        source,
      ]);
      await t.store.run('UPDATE review_followups SET source_digest=?', [
        digest(source),
      ]);
      const [record] = await listed(t);
      assert.equal(
        record.fileUrl,
        `https://${host}/org/repo/blob/${head}/src/feature.mjs#L12`
      );
    }
  });

  it(`cleans up the other projects when one has damaged settings (${driver})`, async () => {
    await using t = await services();
    const { projects, settings, queue } = t.services;
    await reviewed(t, [
      minor('a', { origin: 'out-of-scope' }),
      minor('b', { origin: 'out-of-scope' }),
    ]);
    const damaged = await projects.create({
      name: 'a-damaged',
      sourceKind: 'path',
      source: '/srv/damaged',
    });
    const [first] = await listed(t);
    await t.store.run('UPDATE review_followups SET project_id=? WHERE id=?', [
      damaged.id,
      first.id,
    ]);
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      '[]',
      damaged.id,
    ]);
    await settings.update('swarm', { review: { autoCleanUp: true } });
    await pass(t);
    const queued = await queue.list({ state: 'queued' });
    assert.deepEqual(
      queued.map(job => [job.createdBy, job.projectId !== damaged.id]),
      [['vespiary', true]]
    );
  });

  it(`tidies an existing list in batches and says so once (${driver})`, async () => {
    await using t = await services();
    const { projects, followups } = t.services;
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'path',
      source: '/srv/demo',
    });
    for (let i = 0; i < 120; i++) {
      const item = minor(`site${i}`, {
        severity: i % 3 ? 'low' : 'medium',
        class: i % 4 ? 'logic' : 'failing-check',
      });
      await t.store.run(
        `INSERT INTO review_followups (id, project_id, work_id, review_id, head, source_digest, fingerprint, finding, reason, created_at, seen_at, private_context, works)
         VALUES (?,?,?,'review',?,'source',?,?,'below-release-bar',?,?,0,?)`,
        [
          item.id,
          project.id,
          `j_${i}`,
          head,
          item.id,
          JSON.stringify(item),
          t.clock.now(),
          t.clock.now(),
          `j_${i}`,
        ]
      );
    }
    const closed = async () => {
      const row = await t.store.get(
        'SELECT COUNT(*) AS n FROM review_followups WHERE checked_at>0'
      );
      return Number(row?.n);
    };
    t.clock.advance(2 * MINUTE_MS);
    await followups.tick();
    const first = await closed();
    assert.equal(first, 50);
    assert.equal(t.eventsOf('alert').length, 0);
    await followups.tick();
    await followups.tick();
    const last = await closed();
    assert.equal(last, 120);
    const alerts = t.eventsOf('alert');
    assert.equal(alerts.length, 1);
    assert.equal(
      alerts[0].data.text,
      'Closed as minor or out of date: 60. Failed checks moved to the known problems of their project: 30. Follow-ups that need you: 0.'
    );
    const open = await followups.counts(all);
    assert.deepEqual(open, { person: 0, agents: 30 });
    await pass(t);
    assert.equal(t.eventsOf('alert').length, 1);
  });
}

it('starts a review follow-up on the branch that received the review', async () => {
  await using t = await createTestServices();
  const { projects, followups, jobs } = t.services;
  await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    providerOverrides: { review: converge },
  });
  const id = await reviewed(t, [outside('follow')]);
  await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [id]);
  const [record] = await listed(t);
  const { jobId } = await followups.queueJob(all, [record.id], by);
  const job = await jobs.get(jobId);
  assert.equal(job.baseRef, 'integration');
});

for (const [entry, base] of /** @type {const} */ ([
  ['selection', 'next'],
  ['clean-up', 'next'],
  ['selection', 'main'],
])) {
  it(`joins only a fix for the same branch (${entry}, ${base})`, async () => {
    await using t = await createTestServices();
    const { projects, followups, jobs, queue } = t.services;
    await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://example.test/owner/demo.git',
      defaultBranch: 'main',
      providerOverrides: { review: converge },
    });
    await reviewed(t, [outside('save')]);
    const [first] = await listed(t);
    const fix = await followups.queueJob(all, [first.id], by);
    // Out of the way of the next review.
    await queue.park(fix.jobId, by);
    const id = await reviewed(
      t,
      [outside('save.cell', { class: 'data-loss' })],
      { branch: 'other' }
    );
    await queue.resume(fix.jobId, by);
    await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [base, id]);
    const records = await listed(t);
    const other = records.find(item => item.workId === id);
    const { jobId } = await (entry === 'selection'
      ? followups.queueJob(all, [String(other?.id)], by)
      : followups.cleanUp(all, 'demo', by));
    assert.equal(jobId === fix.jobId, base === 'main');
    const job = await jobs.get(jobId);
    assert.equal(job.baseRef, base);
    assert.equal(job.parentId, null);
  });
}

for (const [entry, driver] of DRIVERS.flatMap(storeDriver =>
  ['batch', 'single', 'project clean-up', 'scheduled clean-up'].map(
    caller => /** @type {const} */ ([caller, storeDriver])
  )
)) {
  it(`only counts and queues current-source follow-ups (${entry}, ${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { projects, followups } = t.services;
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://example.test/owner/old.git',
      defaultBranch: 'main',
      providerOverrides: { review: converge },
    });
    const first = await reviewed(t, [outside('older')]);
    await t.store.run("UPDATE jobs SET base_ref='next' WHERE id=?", [first]);
    await t.store.run('UPDATE projects SET source=? WHERE id=?', [
      'https://example.test/owner/replacement.git',
      project.id,
    ]);
    const actor = entry === 'scheduled clean-up' ? { by: KEEPER } : by;
    if (entry.endsWith('clean-up')) {
      const overview = await followups.cleanUps(all, actor.by);
      assert.deepEqual(overview, []);
      await assert.rejects(
        followups.cleanUp(all, 'demo', actor),
        /Nothing to clean up/
      );
    }
    await reviewed(t, [outside('newer')], { branch: 'other' });
    const [current, stale] = await listed(t);
    if (entry === 'batch') {
      const result = await followups.queueJob(all, [stale.id, current.id], by);
      assert.ok('groups' in result);
      assert.equal(result.count, 1);
      const [old, fresh] = result.groups;
      assert.deepEqual(old.ids, [stale.id]);
      assert.match(String(old.error), /project source changed/);
      assert.ok(fresh.jobId);
    } else if (entry === 'single') {
      await assert.rejects(
        followups.queueJob(all, [stale.id], by),
        /project source changed/
      );
    } else {
      const [overview] = await followups.cleanUps(all, actor.by);
      assert.equal(overview.open, 1);
      const result = await followups.cleanUp(all, 'demo', actor);
      assert.equal(result.count, 1);
      const [running] = await followups.cleanUps(all, actor.by);
      assert.equal(running.open, 0);
      assert.equal(running.jobId, result.jobId);
    }
    const [fresh, old] = await listed(t);
    assert.equal(Boolean(fresh.jobId), entry !== 'single');
    assert.equal(old.jobId, null);
  });
}

for (const outcome of ['committed', 'unreadable', 'rolled back']) {
  it(`reconciles a lost follow-up commit reply (${outcome})`, async ({
    mock,
  }) => {
    await using t = await createTestServices();
    const { followups } = t.services;
    const first = await reviewed(t, [outside('first')]);
    await t.store.run("UPDATE jobs SET base_ref='next' WHERE id=?", [first]);
    await reviewed(t, [outside('second')], { branch: 'other' });
    const [one, two] = await listed(t);

    const tx = t.store.tx.bind(t.store);
    const get = t.store.get.bind(t.store);
    const away = new StoreAway(new Error('Lost COMMIT reply'));
    /** @type {typeof tx} */
    const loseReply = async (body, options) => {
      await tx(async db => {
        await body(db);
        if (outcome === 'rolled back') {
          throw new CommitUnknown(away);
        }
      }, options);
      if (outcome === 'unreadable') {
        /** @type {typeof get} */
        const read = async (sql, params) => {
          if (
            sql.includes('FROM review_followups f') &&
            params?.includes(one.id)
          ) {
            throw away;
          }
          return get(sql, params);
        };
        mock.method(t.store, 'get', read);
      }
      throw new CommitUnknown(away);
    };
    mock.method(t.store, 'tx', loseReply, { times: 1 });

    const result = await followups.queueJob(all, [one.id, two.id], by);
    assert.ok('groups' in result);
    assert.equal(result.count, outcome === 'committed' ? 2 : 1);
    const [firstResult, secondResult] = result.groups;
    const [firstSaved, secondSaved] = await listed(t);
    if (outcome === 'committed') {
      assert.deepEqual(firstResult, { ids: [one.id], jobId: firstSaved.jobId });
    } else {
      assert.equal(firstResult.unknown, true);
      assert.match(String(firstResult.error), /look before you try again/);
      assert.equal(Boolean(firstSaved.jobId), outcome === 'unreadable');
    }
    assert.ok(secondResult.jobId);
    assert.equal(secondResult.jobId, secondSaved.jobId);
  });
}

for (const [sourceKind, source] of /** @type {const} */ ([
  ['git', 'https://example.test/owner/demo.git'],
  ['path', '/srv/demo'],
])) {
  for (const ref of ['refs/tags/v1', null, 'next']) {
    it(`queues each known branch independently (${sourceKind}, ${ref})`, async () => {
      await using t = await createTestServices();
      const { projects, followups, jobs } = t.services;
      await projects.create({
        name: 'demo',
        sourceKind: /** @type {'git'} */ (sourceKind),
        source,
        defaultBranch: 'main',
        providerOverrides: { review: converge },
      });
      const first = await reviewed(t, [outside('older')]);
      await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [ref, first]);
      t.clock.advance(1000);
      await reviewed(t, [outside('newer')], { branch: 'other' });
      const items = await listed(t);
      const result = await followups.queueJob(
        all,
        items.map(item => item.id),
        by
      );
      assert.ok('groups' in result);
      assert.equal(result.count, ref === 'next' ? 2 : 1);
      const [newer, older] = result.groups;
      assert.ok(newer.jobId);
      const job = await jobs.get(newer.jobId);
      assert.equal(job.baseRef, 'main');
      if (ref === 'next') {
        assert.ok(older.jobId);
        const other = await jobs.get(older.jobId);
        assert.equal(other.baseRef, 'next');
      } else {
        assert.match(String(older.error), /known base/);
      }
    });

    it(`ranks cleanup within known branches (${sourceKind}, ${ref})`, async () => {
      await using t = await createTestServices();
      const { projects, followups, jobs } = t.services;
      await projects.create({
        name: 'demo',
        sourceKind: /** @type {'git'} */ (sourceKind),
        source,
        defaultBranch: 'main',
        providerOverrides: { review: converge },
      });
      const first = await reviewed(t, [outside('older')]);
      await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [ref, first]);
      t.clock.advance(1000);
      const second = await reviewed(t, [outside('newer')], { branch: 'other' });
      const { jobId, count } = await followups.cleanUp(all, 'demo', by);
      assert.equal(count, 1);
      const job = await jobs.get(jobId);
      assert.equal(job.baseRef, ref === 'next' ? 'next' : 'main');
      const records = await listed(t);
      assert.equal(
        records.find(item => item.workId === (ref === 'next' ? second : first))
          ?.jobId,
        null
      );
    });
  }
}
