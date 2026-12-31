/** @import { Approval } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { decisionInput } from '#services/decision-input.mjs';
import { choiceOf } from '#services/decision-result.mjs';
import { inboxOf } from '#services/notifications.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const origin = { by: 'token:orchestrator' };
const input = {
  title: 'Make a choice',
  context: 'Some **context** for the owner.',
  options: [
    { label: 'Proceed', consequence: 'Return the answer.' },
    { label: 'Defer', consequence: 'Keep the work parked.' },
  ],
  default: 'Defer',
  recommendation: 'Proceed',
};
const owner = { approve: true, by: 'Owner', via: 'web', roles: ['owner'] };

it('allows typed option actions and rejects arbitrary operations', () => {
  assert.equal(decisionInput.safeParse(input).success, true);
  assert.equal(
    decisionInput.safeParse({
      ...input,
      options: [
        { ...input.options[0], action: { type: 'shell', command: 'publish' } },
        input.options[1],
      ],
    }).success,
    false
  );
});

for (const driver of DRIVERS) {
  it(`expires a legacy generic decision alongside typed approvals (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals } = t.services;
    await t.store.run(
      `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, state, created_at, expires_at)
       VALUES (?, ?, 'decision', 'Legacy approval', '{}', ?, 'pending', ?, ?)`,
      ['legacy', 'LEGACY', origin.by, t.clock.now(), t.clock.now() + 5000]
    );
    const typed = await approvals.createDecision(
      { ...input, expires_in: 5 },
      origin
    );
    t.clock.advance(5000);
    const expired = await approvals.expireDue();
    assert.deepEqual(new Set(expired), new Set(['legacy', typed.id]));
    const legacy = await approvals.get('LEGACY');
    assert.equal(legacy.kind, 'decision');
    assert.equal(legacy.state, 'expired');
    const answers = await approvals.decisionAnswers(origin.by);
    assert.deepEqual(
      answers.map(answer => answer.ref),
      [typed.ref]
    );
  });

  for (const operation of [
    'enqueue',
    'resume',
    'retry',
    'rerun',
    'lease',
    'replay',
    'start',
    'fail',
  ]) {
    it(`enforces a stopped review series during ${operation} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { approvals, queue } = t.services;
      const project = await createProject(t.services);
      const root = await queue.enqueue(
        { project: project.id, title: 'Root', prompt: 'Implement it.' },
        origin
      );
      if (operation === 'lease') {
        const first = await queue.lease({ nodeId: t.nodeId });
        assert.ok(first);
        await queue.complete(root.id, first.leaseToken, {
          memory: { peak: 512 * 2 ** 20, oom: false },
        });
      } else {
        await queue.cancel(root.id, origin);
      }
      const fix = await queue.enqueue(
        {
          project: project.id,
          title: 'Fix',
          prompt: 'Fix it.',
          parentId: root.id,
        },
        origin
      );
      await queue.cancel(fix.id, origin);
      const reviewInput = {
        project: project.id,
        title: 'Review',
        prompt: 'Review it.',
        kind: /** @type {const} */ ('review'),
        parentId: fix.id,
      };
      const review = await queue.enqueue(reviewInput, origin);
      let active = null;
      if (['fail', 'replay', 'start'].includes(operation)) {
        active = await queue.lease({
          nodeId: t.nodeId,
          requestId: 'review-lease',
        });
      }
      if (operation !== 'lease' && !active) {
        await queue.cancel(review.id, origin);
      }
      const stop = await approvals.createDecision(
        {
          ...input,
          work_ref: root.id,
          options: [
            {
              ...input.options[0],
              action: { type: 'cancel_review', workItem: root.id },
            },
            input.options[1],
          ],
        },
        origin
      );
      await approvals.decide(stop.ref, { ...owner, option: 'Proceed' });

      const mutate = {
        enqueue: () => queue.enqueue(reviewInput, origin),
        resume: () => queue.resume(review.id, origin),
        retry: () => queue.retry(review.id, origin),
        rerun: () => queue.rerun(review.id, origin),
      };
      if (operation === 'lease') {
        const unrelated = await queue.enqueue(
          { project: project.id, title: 'Other work', prompt: 'Continue.' },
          origin
        );
        const queued = await queue.list();
        assert.deepEqual(
          queued.map(job => [job.id, job.position]),
          [
            [review.id, undefined],
            [unrelated.id, 1],
          ]
        );
        const leased = await queue.lease({
          nodeId: t.nodeId,
          memory: { free: 2 ** 30, ceiling: 4 * 2 ** 30, auto: true },
          memoryBlocked: () => assert.fail('Stopped review blocked admission'),
        });
        assert.equal(leased?.id, unrelated.id);
      } else if (operation === 'replay') {
        const replay = await queue.lease({
          nodeId: t.nodeId,
          requestId: 'review-lease',
        });
        assert.equal(replay, null);
      } else if (operation === 'start') {
        assert.ok(active);
        await assert.rejects(
          queue.markRunning(review.id, active.leaseToken),
          /owner stopped this review series/i
        );
      } else if (operation === 'fail') {
        assert.ok(active);
        assert.equal(active.id, review.id);
        const failed = await queue.fail(review.id, active.leaseToken, {
          error: 'Temporary failure',
        });
        assert.equal(failed.state, 'parked');
        assert.equal(failed.metadata.parkReason, 'held');
      } else {
        await assert.rejects(
          mutate[/** @type {keyof typeof mutate} */ (operation)](),
          /owner stopped this review series/i
        );
      }
    });
  }

  for (const scenario of ['standalone rerun', 'delete root', 'delete fix']) {
    it(`keeps a review stopped after ${scenario} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { approvals, jobs, queue } = t.services;
      const project = await createProject(t.services);
      const job = { project: project.id, title: 'Work', prompt: 'Review it.' };
      const standalone = scenario === 'standalone rerun';
      const root = await queue.enqueue(
        { ...job, ...(standalone && { kind: 'review' }) },
        origin
      );
      await queue.cancel(root.id, origin);
      let fix = root;
      let review = root;
      if (!standalone) {
        fix = await queue.enqueue({ ...job, parentId: root.id }, origin);
        review = await queue.enqueue(
          { ...job, kind: 'review', parentId: fix.id },
          origin
        );
        await queue.cancel(fix.id, origin);
      }
      const stop = await approvals.createDecision(
        {
          ...input,
          work_ref: root.id,
          options: [
            {
              ...input.options[0],
              action: { type: 'cancel_review', workItem: root.id },
            },
            input.options[1],
          ],
        },
        origin
      );
      await approvals.decide(stop.ref, { ...owner, option: 'Proceed' });

      if (standalone) {
        await assert.rejects(queue.rerun(review.id, origin), /owner stopped/i);
      } else {
        const { deleted } = await jobs.remove(
          { ids: [scenario === 'delete fix' ? fix.id : root.id] },
          origin
        );
        assert.equal(deleted, 1);
        const leased = await queue.lease({ nodeId: t.nodeId });
        assert.equal(leased, null);
      }
    });
  }

  for (const outcome of ['stop', 'extend']) {
    for (const scenario of ['standalone rerun', 'delete root', 'delete fix']) {
      it(`keeps the review ${outcome} after ${scenario} (${driver})`, async () => {
        await using t = await createTestServices({ driver });
        const { approvals, jobs, queue } = t.services;
        const project = await createProject(t.services);
        const work = {
          project: project.id,
          title: 'Review',
          prompt: 'Review it.',
        };
        const standalone = scenario === 'standalone rerun';
        const root = await queue.enqueue(
          { ...work, kind: standalone ? 'review' : 'agent' },
          origin
        );
        await queue.cancel(root.id, origin);
        let parent = root;
        let review;
        if (!standalone) {
          parent = await queue.enqueue({ ...work, parentId: root.id }, origin);
          await queue.cancel(parent.id, origin);
          review = await queue.enqueue(
            { ...work, kind: 'review', parentId: parent.id },
            origin
          );
        } else {
          review = await queue.rerun(root.id, origin);
        }

        const decision = await approvals.createDecision(
          {
            ...input,
            work_ref: root.id,
            options: [
              {
                ...input.options[0],
                action: {
                  type:
                    outcome === 'stop' ? 'cancel_review' : 'extend_review_cap',
                  workItem: root.id,
                },
              },
              input.options[1],
            ],
          },
          origin
        );
        await approvals.decide(decision.ref, { ...owner, option: 'Proceed' });
        const queued = await queue.list();
        assert.equal(
          queued.find(job => job.id === review.id)?.reviewStopped,
          outcome === 'stop' ? true : undefined
        );
        if (outcome === 'stop' && standalone) {
          const leased = await queue.lease({ nodeId: t.nodeId });
          assert.equal(leased?.id, undefined);
        }
        const deleted = await jobs.remove(
          { ids: [scenario === 'delete fix' ? parent.id : root.id] },
          origin
        );
        assert.equal(deleted.deleted, 1);
        if (outcome === 'stop') {
          const leased = await queue.lease({ nodeId: t.nodeId });
          assert.equal(leased?.id, undefined);
        }
        const grant = await approvals.reviewAllowance(review.id);
        assert.equal(grant.cancelled, outcome === 'stop');
        assert.equal(grant.extra, outcome === 'extend' ? 1 : 0);
      });
    }
  }

  for (const scenario of ['standalone', 'intermediate fix', 'pending Stop']) {
    it(`keeps one review series through ${scenario} history deletion (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { approvals, jobs, queue } = t.services;
      const project = await createProject(t.services);
      const work = {
        project: project.id,
        title: 'Review',
        prompt: 'Review it.',
      };
      const intermediate = scenario === 'intermediate fix';
      const root = await queue.enqueue(
        { ...work, kind: intermediate ? 'agent' : 'review' },
        origin
      );
      await queue.cancel(root.id, origin);
      let removed = root;
      if (intermediate) {
        removed = await queue.enqueue({ ...work, parentId: root.id }, origin);
        await queue.cancel(removed.id, origin);
      }

      const next = () =>
        intermediate
          ? queue.enqueue(
              { ...work, kind: 'review', parentId: removed.id },
              origin
            )
          : queue.rerun(root.id, origin);
      const first = await next();
      const second = await next();
      const target = scenario === 'standalone' ? first.id : root.id;
      /**
       * Files a review decision from the same series.
       * @param {string} workItem - Job the decision names
       * @param {'cancel_review' | 'extend_review_cap'} type - Review action
       * @returns {Promise<Approval>}
       */
      const file = (workItem, type) =>
        approvals.createDecision(
          {
            ...input,
            work_ref: workItem,
            options: [
              { ...input.options[0], action: { type, workItem } },
              input.options[1],
            ],
          },
          origin
        );
      let pending;
      if (scenario === 'pending Stop') {
        pending = await file(target, 'cancel_review');
      }
      const deleted = await jobs.remove({ ids: [removed.id] }, origin);
      assert.equal(deleted.deleted, 1);
      if (!pending) {
        pending = await file(target, 'cancel_review');
      }
      const stop = pending;
      const scoped = await approvals.list({ projectIds: [project.id] });
      assert.ok(scoped.some(approval => approval.id === stop.id));
      const other = await approvals.list({ projectIds: ['p_unrelated'] });
      assert.deepEqual(other, []);
      const stopped = await approvals.decide(stop.ref, {
        ...owner,
        option: 'Proceed',
      });
      assert.equal(stopped.state, 'approved');
      const leased = await queue.lease({ nodeId: t.nodeId });
      assert.equal(leased, null);

      const extend = await file(second.id, 'extend_review_cap');
      await approvals.decide(extend.ref, { ...owner, option: 'Proceed' });
      for (const job of [first, second]) {
        const grant = await approvals.reviewAllowance(job.id);
        assert.equal(grant.root, root.id);
        assert.equal(grant.cancelled, false);
        assert.equal(grant.extra, 1);
      }
    });
  }

  it(`keeps a rerun of a fix in the stopped series after deleting its parent (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals, jobs, queue } = t.services;
    const project = await createProject(t.services);
    const work = { project: project.id, title: 'Fix', prompt: 'Fix it.' };
    const root = await queue.enqueue(work, origin);
    const fix = await queue.enqueue({ ...work, parentId: root.id }, origin);
    await queue.cancel(root.id, origin);
    await queue.cancel(fix.id, origin);
    const stop = await approvals.createDecision(
      {
        ...input,
        work_ref: root.id,
        options: [
          {
            ...input.options[0],
            action: { type: 'cancel_review', workItem: root.id },
          },
          input.options[1],
        ],
      },
      origin
    );
    await approvals.decide(stop.ref, { ...owner, option: 'Proceed' });
    const removed = await jobs.remove({ ids: [root.id] }, origin);
    assert.equal(removed.deleted, 1);
    const rerun = await queue.rerun(fix.id, origin);
    assert.equal(rerun.parentId, null);
    await assert.rejects(
      queue.enqueue({ ...work, kind: 'review', parentId: rerun.id }, origin),
      /owner stopped this review series/
    );
  });

  it(`only enacts a review extension once and wakes with its audited choice (${driver})`, async () => {
    const t = await createTestServices({ driver });
    try {
      const { approvals, audit, queue } = t.services;
      const project = await createProject(t.services);
      const job = await queue.enqueue(
        { project: project.id, title: 'Work', prompt: 'Implement it.' },
        origin
      );
      const approval = await approvals.createDecision(
        {
          ...input,
          work_ref: job.id,
          options: [
            {
              ...input.options[0],
              action: { type: 'extend_review_cap', workItem: job.id },
            },
            input.options[1],
          ],
        },
        origin
      );
      await assert.rejects(
        approvals.decide(approval.ref, {
          ...owner,
          roles: ['approver'],
          option: 'Proceed',
        }),
        { code: 'E_FORBIDDEN' }
      );
      await assert.rejects(approvals.decide(approval.ref, owner), {
        code: 'E_INVALID',
      });
      const decision = { ...owner, option: 'Proceed', note: 'One round only.' };
      const attempts = await Promise.allSettled([
        approvals.decide(approval.ref, decision),
        approvals.decide(approval.ref, decision),
      ]);
      assert.equal(
        attempts.filter(result => result.status === 'fulfilled').length,
        1
      );
      const allowance = await approvals.reviewAllowance(job.id);
      assert.equal(allowance.extra, 1);
      const rows = await audit.list({ action: 'decision.answer' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.data.option, 'Proceed');
      const [answer] = await approvals.decisionAnswers(origin.by);
      assert.equal(answer?.choice, 'Proceed');
      assert.equal(answer?.note, 'One round only.');
      await approvals.recordDecisionWake(origin.by, [approval.ref]);
      const delivered = await approvals.decisionAnswers(origin.by);
      assert.deepEqual(delivered, []);
    } finally {
      await t.cleanup();
    }
  });

  it(`reminds once per escalation window and selects the passive default on expiry (${driver})`, async () => {
    const t = await createTestServices({ driver });
    try {
      const { approvals, settings } = t.services;
      await settings.update('messaging', {
        notifications: { reminderMinutes: 60 },
      });
      const approval = await approvals.createDecision(
        { ...input, expires_in: 7200 },
        origin
      );
      t.clock.advance(3600_000);
      await approvals.expireDue();
      await approvals.expireDue();
      assert.equal(
        t.eventsOf('approval.requested').filter(e => e.data.reminder).length,
        1
      );
      const stale = await approvals.staleDecisions();
      assert.equal(stale, 1);
      t.clock.advance(3600_000);
      await approvals.expireDue();
      const expired = await approvals.get(approval.ref);
      assert.equal(expired.state, 'expired');
      assert.equal(expired.detail.choice, 'Defer');
      const active = await approvals.staleDecisions();
      assert.equal(active, 0);
    } finally {
      await t.cleanup();
    }
  });
}

it('validates linked work and expiry labels and routes approved failover choices', async () => {
  await using t = await createTestServices();
  const { approvals, queue } = t.services;
  const project = await createProject(t.services);
  const job = await queue.enqueue(
    {
      project: project.id,
      title: 'Release notes',
      prompt: 'Write the release notes.',
      provider: 'claude',
    },
    origin
  );
  const choices = [
    {
      ...input.options[0],
      action: /** @type {const} */ ({
        type: 'set_model',
        job: job.id,
        target: { provider: 'codex' },
      }),
    },
    input.options[1],
  ];
  await assert.rejects(
    approvals.createDecision(
      {
        ...input,
        options: choices,
      },
      origin
    ),
    { code: 'E_INVALID' }
  );
  await assert.rejects(
    approvals.createDecision(
      {
        ...input,
        work_ref: job.id,
        default: 'Proceed',
        options: choices,
      },
      origin
    ),
    { code: 'E_INVALID' }
  );
  const approval = await approvals.createDecision(
    {
      ...input,
      work_ref: job.id,
      options: choices,
    },
    origin
  );
  await approvals.decide(approval.ref, { ...owner, option: 'Proceed' });
  const updated = await t.services.jobs.get(job.id);
  assert.equal(updated.provider, 'codex');
});

it('lets the owner clarify a request they sent to the orchestrator', async () => {
  await using t = await createTestServices();
  const { approvals, people, requests } = t.services;
  const person = await people.create({ name: 'Owner', roles: ['owner'] });
  const request = await requests.post({
    text: 'Schedule the release.',
    source: 'web',
    fromLabel: person.name,
    personId: person.id,
    requesterId: person.id,
  });
  const approval = await approvals.createDecision(
    {
      ...input,
      work_ref: request.id,
      default: 'Proceed',
      options: [
        input.options[0],
        {
          ...input.options[1],
          action: { type: 'request_clarification' },
        },
      ],
    },
    origin
  );
  assert.deepEqual(
    t.eventsOf('request.escalated').map(event => event.data),
    [{ requestId: request.id, ref: approval.ref }]
  );
  await assert.rejects(
    approvals.decide(approval.ref, {
      ...owner,
      principal: person.id,
      option: 'Proceed',
    }),
    /requesters cannot decide their own approvals/
  );
  await approvals.decide(approval.ref, {
    ...owner,
    principal: person.id,
    option: 'Defer',
    note: 'Tomorrow.',
  });
  const updated = await requests.get(request.id);
  assert.equal(updated.status, 'open');
  const [wake] = await approvals.decisionAnswers(origin.by);
  assert.equal(wake?.note, 'Tomorrow.');
  const entries = await t.services.audit.list({ action: 'decision.answer' });
  assert.equal(entries[0]?.actorPersonId, person.id);
});

it('refuses a blank note where the note is the answer', async () => {
  await using t = await createTestServices();
  const { approvals } = t.services;
  const approval = await approvals.createDecision(
    {
      ...input,
      recommendation: 'Answer in note',
      options: [
        { label: 'Answer in note', consequence: 'Return your instructions.' },
        input.options[1],
      ],
    },
    origin
  );
  for (const note of [undefined, '', '  \n ']) {
    await assert.rejects(
      approvals.decide(approval.ref, {
        ...owner,
        option: 'Answer in note',
        note,
      }),
      { code: 'E_INVALID', message: /Add a note: “Answer in note”/ }
    );
  }
  const pending = await approvals.get(approval.ref);
  assert.equal(pending.state, 'pending');
  await approvals.decide(approval.ref, {
    ...owner,
    option: 'Answer in note',
    note: 'Ship it on Monday.',
  });
  const [wake] = await approvals.decisionAnswers(origin.by);
  assert.equal(wake?.note, 'Ship it on Monday.');
});

for (const driver of DRIVERS) {
  for (const type of /** @type {const} */ (['reauthorize', 'accept_terms'])) {
    it(`requires a current owner workflow receipt for ${type} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { accounts, approvals, terms, people } = t.services;
      const person = await people.create({ name: 'Owner', roles: ['owner'] });
      const account = await accounts.create({
        provider: 'codex',
        label: 'Decision target',
        authKind: 'api_key',
        secret: 'initial',
      });
      const actionFor = (/** @type {string} */ id) =>
        type === 'reauthorize'
          ? { type: /** @type {const} */ ('reauthorize'), connection: id }
          : {
              type: /** @type {const} */ ('accept_terms'),
              integration: `agent:${id}`,
            };
      const ask = (/** @type {string} */ id) =>
        approvals.createDecision(
          {
            ...input,
            options: [
              { ...input.options[0], action: actionFor(id) },
              input.options[1],
            ],
          },
          origin
        );
      const answer = { ...owner, principal: person.id, option: 'Proceed' };
      const missing = await ask('missing');
      const decision = await ask(account.id);
      for (const approval of [missing, decision]) {
        await assert.rejects(
          approvals.decide(approval.ref, answer),
          /Complete the .* workflow|Complete the terms review/
        );
        const pending = await approvals.get(approval.ref);
        assert.equal(pending.state, 'pending');
      }
      t.clock.advance(1);
      if (type === 'reauthorize') {
        await accounts.update(
          account.id,
          { secret: 'replacement' },
          { ...owner, personId: person.id }
        );
      } else {
        const { TERMS } = await import('#web/lib/terms.mjs');
        await terms.record(
          {
            challengeId: 'verified',
            kind: 'codex',
            person: person.name,
            personId: person.id,
            termsAccepted: true,
            via: 'web',
            version: TERMS.codex.version,
          },
          account.id
        );
      }
      const approved = await approvals.decide(decision.ref, answer);
      assert.equal(approved.state, 'approved');
    });
  }
}

for (const driver of DRIVERS) {
  for (const change of [false, true]) {
    it(`needs this owner's own ${change ? 'change to' : 'connection of'} the proposed channel (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { approvals, audit, people } = t.services;
      const person = await people.create({ name: 'Owner', roles: ['owner'] });
      const other = await people.create({ name: 'Other', roles: ['owner'] });
      const action = {
        type: /** @type {const} */ ('connect_channel'),
        platform: /** @type {const} */ ('telegram'),
        ...(change && { channel: 'team', current: { commands: true } }),
        values: { commands: false },
        reason: 'Fewer interruptions.',
      };
      const proposal = {
        ...input,
        default: null,
        options: [{ ...input.options[0], action }, input.options[1]],
      };
      /**
       * @param {{ by?: string, target?: string, platform?: string, via?: string, action?: string }} [entry]
       * @returns {Promise<string>} The id of the saved request.
       */
      const saved = ({
        by = person.id,
        target = change ? 'team' : 'phone',
        platform = 'telegram',
        via = 'web',
        action: name = change ? 'update' : 'create',
      } = {}) =>
        audit.record({
          actor: 'person',
          actorPersonId: by,
          via,
          action: `messaging.channel.${name}`,
          target,
          data: { platform },
        });

      await assert.rejects(approvals.createDecision(proposal, origin), {
        code: 'E_INVALID',
        message: /action/,
      });
      const none = await approvals.pending();
      assert.deepEqual(none, []);

      await saved();
      t.clock.advance(1);
      const filed = await approvals.createDecision(proposal, {
        ...origin,
        proposal: true,
      });
      const answer = { ...owner, principal: person.id, option: 'Proceed' };
      for (const via of ['cli', 'telegram:team', 'token', 'socket']) {
        await assert.rejects(
          approvals.decide(filed.ref, { ...answer, via }),
          /in the dashboard/,
          via
        );
      }
      const approver = await people.create({
        name: 'Approver',
        roles: ['approver'],
      });
      await assert.rejects(
        approvals.decide(filed.ref, { ...answer, principal: approver.id }),
        { code: 'E_FORBIDDEN' }
      );
      await saved({ by: other.id });
      await saved({ via: 'socket' });
      await saved(change ? { target: 'other' } : { platform: 'discord' });
      await saved({ action: change ? 'create' : 'update' });
      await assert.rejects(
        approvals.decide(filed.ref, answer),
        /Save the channel in its form first/
      );
      const open = await approvals.get(filed.ref);
      assert.equal(open.state, 'pending');

      await saved();
      const approved = await approvals.decide(filed.ref, answer);
      assert.equal(approved.state, 'approved');
      const [wake, ...rest] = await approvals.decisionAnswers(origin.by);
      assert.deepEqual([wake?.ref, wake?.choice], [filed.ref, 'Proceed']);
      assert.deepEqual(rest, []);
      await approvals.recordDecisionWake(origin.by, [filed.ref]);
      const again = await approvals.decisionAnswers(origin.by);
      assert.deepEqual(again, []);
    });
  }
}

for (const driver of DRIVERS) {
  it(`lets only an owner's fresh passkey add checks, and never nags about them (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals, audit, people } = t.services;
    const person = await people.create({ name: 'Owner', roles: ['owner'] });
    const approver = await people.create({
      name: 'Approver',
      roles: ['approver'],
    });
    const action = {
      type: /** @type {const} */ ('add_checks'),
      project: 'p_demo',
      commands: [['npm', 'test']],
      source: 'AGENTS.md:12',
    };
    const proposal = {
      ...input,
      default: null,
      options: [{ ...input.options[0], action }, input.options[1]],
    };
    assert.equal(decisionInput.safeParse(proposal).success, false);
    await assert.rejects(approvals.createDecision(proposal, origin), {
      code: 'E_INVALID',
      message: /action/,
    });
    const filed = await approvals.createDecision(proposal, {
      ...origin,
      key: 'checks:p_demo',
      proposal: true,
    });
    const other = await approvals.createDecision(input, origin);
    // Reminders are off unless somebody sets them.
    await t.services.settings.update('messaging', {
      notifications: { reminderMinutes: 60 },
    });

    t.clock.advance(5 * 3_600_000);
    await approvals.expireDue();
    const reminded = t
      .eventsOf('approval.requested')
      .filter(({ data }) => data.reminder)
      .map(({ data }) => data.ref);
    assert.deepEqual(reminded, [other.ref]);
    const overdue = await approvals.staleDecisions();
    assert.equal(overdue, 1);
    const inbox = await inboxOf(t.services, person, t.clock.now());
    assert.deepEqual(
      new Map(inbox.items.map(({ ref, detail }) => [ref, detail])),
      new Map([
        [filed.ref, 'orchestrator.decision'],
        [other.ref, 'Decision overdue'],
      ])
    );

    const answer = {
      ...owner,
      principal: person.id,
      option: 'Proceed',
      passkeyConfirmed: true,
    };
    for (const wrong of [
      { via: 'cli' },
      { via: 'telegram:team' },
      { via: 'token' },
      { via: 'socket' },
      { passkeyConfirmed: false },
      { principal: approver.id },
    ]) {
      await assert.rejects(
        approvals.decide(filed.ref, { ...answer, ...wrong }),
        { code: 'E_FORBIDDEN' },
        JSON.stringify(wrong)
      );
    }
    await assert.rejects(
      approvals.approveSelected(filed.id, 'batch', {
        by: 'Owner',
        principal: person.id,
        via: 'web',
        roles: ['owner'],
      }),
      /explicit option/
    );
    const open = await approvals.get(filed.ref);
    assert.equal(open.state, 'pending');
    // Also once others than owners may answer decisions.
    for (const [roles, allowed] of /** @type {const} */ ([
      [['admin'], false],
      [['owner'], true],
    ])) {
      const choose = () => choiceOf(open, { ...answer, roles: [...roles] });
      if (allowed) {
        choose();
      } else {
        assert.throws(choose, {
          code: 'E_FORBIDDEN',
          message: /Only an owner/,
        });
      }
    }

    const approved = await approvals.decide(filed.ref, answer);
    assert.equal(approved.detail.confirmed, true);
    const [entry] = await audit.list({ action: 'decision.answer' });
    assert.equal(entry?.actorPersonId, person.id);
    const plain = await approvals.decide(other.ref, answer);
    assert.equal(plain.detail.confirmed, undefined);
  });
}
