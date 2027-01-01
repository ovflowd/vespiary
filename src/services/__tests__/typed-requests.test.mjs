import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { HumanRequest } from '../request-types.js' */

/** @type {TestServices} */
let t;
/** @type {string} */
let jobId;
const by = { by: 'tester' };
beforeEach(async () => {
  t = await createTestServices();
  await createProject(t.services);
  const job = await t.services.queue.enqueue(
    {
      project: 'demo',
      mode: 'rw',
      title: 'work',
      prompt: 'Original instructions here',
    },
    by
  );
  jobId = job.id;
});
afterEach(() => t.cleanup());

/**
 * @param {string} text
 * @param {Record<string,unknown>} [extra]
 * @returns {Promise<HumanRequest>}
 */
const post = (text, extra = {}) =>
  t.services.requests.post({
    fromLabel: 'worker',
    source: 'mcp',
    text,
    jobId,
    ...extra,
  });

it('answers only known facts, audits each rule and suppresses wakes', async () => {
  await t.services.projects.update('demo', {
    providerOverrides: {
      mergeQueue: {
        checks: [['npm', 'run', 'test:ci']],
        jobChecks: [['npm', 'run', 'test:changed']],
      },
    },
  });
  const tree = t.paths.worktree('demo', jobId);
  await mkdir(tree, { recursive: true });
  await writeFile(
    join(tree, 'AGENTS.md'),
    'Use `npm run lint` and `npm test`.'
  );
  for (const [text, expected] of /** @type {const} */ ([
    ['What is the commit-subject length limit?', /1–100/],
    ['Branch naming convention?', new RegExp(`vespiary/${jobId}`)],
    [
      'Which lint and test commands do I run?',
      /npm run test:ci.*npm run test:changed.*npm run lint.*npm test/s,
    ],
    ['The prompt was truncated', /Original instructions here/],
    ['What is my job id?', new RegExp(jobId)],
    ['What is the queue depth?', /1 queued jobs/],
  ])) {
    const request = await post(text);
    assert.equal(request.closeReason, 'auto', text);
    assert.equal(request.replies?.[0]?.by, 'auto-answered by Vespiary');
    assert.match(request.replies?.[0]?.text ?? '', expected);
  }
  const entries = await t.services.audit.list({
    action: 'request.auto_answer',
  });
  assert.equal(entries.length, 6);
  assert.ok(t.eventsOf('request.posted').every(e => e.data.pending === false));
  const unknown = await post('Which changes need review?');
  const permission = await post('May I change the branch name?');
  assert.equal(unknown.waitingOn, 'agent');
  assert.equal(permission.waitingOn, 'human');
  const pending = await pendingIds();
  assert.deepEqual(pending, [unknown.id]);
});

it('names the checks that run on the work, from the defaults or the project', async () => {
  await t.services.settings.update('mergeQueue', {
    checks: [['npm', 'run', 'test:global']],
  });
  const overrides = {
    gitPolicy: { landing: { checks: [['npm', 'run', 'test:unused']] } },
    testCommand: 'make test',
  };
  for (const [policy, checks] of /** @type {const} */ ([
    [{}, ['npm run test:global']],
    [
      { land: { checks: [['npm', 'run', 'test:legacy']] } },
      ['npm run test:legacy'],
    ],
    [
      {
        land: { mergeMethod: 'rebase' },
        mergeQueue: { mergeMethod: 'keep' },
      },
      ['npm run test:global'],
    ],
    [{ mergeQueue: { checks: [] } }, []],
  ])) {
    await t.services.projects.update('demo', {
      providerOverrides: { ...overrides, ...policy },
    });
    const request = await post('Which test commands do I run?');
    assert.deepEqual(request.replies?.[0]?.text.split('\n').slice(1), [
      ...checks,
      'make test',
    ]);
  }
});

it('leaves a question about checks to the orchestrator while the queue settings cannot be read', async () => {
  const { requests, settings, tokens } = t.services;
  const { id } = await tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${jobId}`,
  });
  const question = await post('Which test commands do I run?', {
    requesterId: id,
    accountRef: `token:${id}`,
  });
  assert.equal(question.waitingOn, 'agent');
  const checks = [['npm', 'test']];
  await settings.update('mergeQueue', { checks });
  // Written by a newer version, before a downgrade.
  await t.store.run("UPDATE settings SET value=? WHERE key='mergeQueue'", [
    JSON.stringify({ checks, later: true }),
  ]);
  settings.invalidate();
  await requests.answerBacklog();
  const waiting = await pendingIds();
  assert.deepEqual(waiting, [question.id]);

  await settings.update('mergeQueue', { checks }, { replace: true });
  await requests.answerBacklog();
  const answered = await requests.get(question.id);
  assert.match(answered.replies?.[0]?.text ?? '', /npm test/);
});

/**
 * The questions and updates due on the next orchestrator wake.
 * @returns {Promise<string[]>}
 */
const pendingIds = async () => {
  const pending = await t.services.requests.unanswered(0);
  return pending.map(r => r.id);
};

it('routes information and blockers to the orchestrator and escalates after ten minutes', async () => {
  const { requests } = t.services;
  const question = await post('Waiting on product');
  const info = await post('Build complete', { kind: 'info' });
  assert.equal(info.status, 'open');
  assert.equal(info.waitingOn, 'agent');
  const blocker = await post('Build failed', { kind: 'blocker' });
  const pending = await pendingIds();
  assert.equal(pending[0], blocker.id);
  assert.ok(blocker.priority > question.priority);
  await requests.reply(question.id, 'Hold', by);
  await requests.close(info.id, by);
  await requests.recordWake([blocker]);
  const behind = await requests.countBehind();
  assert.equal(behind, 1);
  t.clock.advance(599999);
  const early = await requests.checkStale();
  assert.equal(early, 0);
  t.clock.advance(1);
  const stale = await requests.countStale();
  assert.equal(stale, 1);
  const moved = await requests.checkStale();
  const again = await requests.checkStale();
  assert.equal(moved, 1);
  assert.equal(again, 0);
  const escalated = await requests.get(blocker.id);
  assert.equal(escalated.waitingOn, 'human');
  assert.equal(escalated.updatedAt, t.clock.now());
  assert.equal(escalated.escalationReason, 'The orchestrator did not answer.');
  assert.deepEqual(escalated.replies, []);
  const stillPending = await pendingIds();
  assert.deepEqual(stillPending, []);
  const warning = await requests.countStale();
  assert.equal(warning, 1);
  const backlog = await requests.countBehind();
  assert.equal(backlog, 0);
  assert.equal(t.eventsOf('request.escalated').length, 1);
  await requests.reply(blocker.id, 'Try again', by);
  const resolved = await requests.countStale();
  assert.equal(resolved, 0);
});

it('keeps a late personal message with the orchestrator and tells only other people', async () => {
  const { people, requests } = t.services;
  const owner = await people.create({ name: 'Robin', roles: ['owner'] });
  const other = await people.create({ name: 'Olga', roles: ['owner'] });
  /**
   * @param {string} text - What the owner wrote
   * @returns {Promise<HumanRequest>}
   */
  const write = text =>
    requests.post({
      text,
      source: 'chat',
      channelId: 'web',
      chatKind: 'dm',
      personId: owner.id,
      fromLabel: 'Robin via Vespiary (web) DM',
    });
  const message = await write('Tell me more about these failed pieces');
  const decision = await write('Should we merge it with the deploy token?');
  assert.equal(decision.waitingOn, 'agent', 'nobody else would answer it');
  await requests.close(decision.id, by);
  const reopened = await requests.reopen(decision.id, by);
  assert.equal(reopened.waitingOn, 'agent');
  await requests.close(decision.id, by);

  t.clock.advance(600_000);
  const moved = await requests.checkStale();
  const again = await requests.checkStale();
  assert.equal(moved, 1);
  assert.equal(again, 0);
  const late = await requests.get(message.id);
  assert.equal(late.waitingOn, 'agent');
  const pending = await pendingIds();
  assert.deepEqual(pending, [message.id], 'delivered once it recovers');

  /**
   * @param {string} viewerId - Whose inbox
   * @returns {Promise<string[]>}
   */
  const seen = async viewerId => {
    const rows = await requests.notices({ viewerId });
    return rows.map(row => row.id);
  };
  const mine = await seen(owner.id);
  const theirs = await seen(other.id);
  assert.deepEqual(mine, []);
  assert.deepEqual(theirs, [message.id]);

  await requests.handOff(message.id, 'Needs a person', by);
  const handedOff = await seen(owner.id);
  assert.deepEqual(handedOff, []);
  const count = await requests.count({
    group: 'human',
    exceptPersonId: owner.id,
  });
  assert.equal(count, 0);
});

it('returns an answered hand-off to the orchestrator, never to the person again', async () => {
  const { requests } = t.services;
  const posted = await requests.post({
    text: 'Which name do you prefer?',
    source: 'mcp',
    fromLabel: 'agent',
  });
  await requests.handOff(posted.id, 'A person knows', {
    by: 'token:orchestrator',
  });
  await requests.reply(posted.id, 'The short one', {
    by: 'Owner',
    agentOnly: false,
  });
  t.clock.advance(3_600_000);
  await requests.checkStale();
  const later = await requests.get(posted.id);
  assert.equal(later.waitingOn, 'agent');
  assert.equal(later.status, 'open');
});

it('returns a hand-off that was routed to a person at once, and every later word of theirs', async () => {
  const { requests } = t.services;
  const posted = await requests.post({
    text: 'May I delete the old branch?',
    source: 'mcp',
    fromLabel: 'token:orchestrator',
  });
  assert.equal(posted.waitingOn, 'human');
  const announced = () =>
    t.store.all(
      "SELECT 1 FROM events WHERE type='request.escalated' AND subject_id=?",
      [posted.id]
    );
  await requests.handOff(posted.id, 'The orchestrator asks.', {
    by: 'token:orchestrator',
  });
  // Its posting already told them.
  const told = await announced();
  assert.deepEqual(told, []);
  const person = { by: 'Owner', agentOnly: false };
  await requests.reply(posted.id, 'Yes', person);
  const first = await requests.get(posted.id);
  assert.equal(first.waitingOn, 'agent');
  await requests.reply(posted.id, 'No, wait', person);
  const second = await requests.get(posted.id);
  assert.equal(second.waitingOn, 'agent');
  assert.ok(Number(second.revision) > Number(first.revision));
});

it('gives back messages an earlier version took from the orchestrator', async () => {
  const { people, requests } = t.services;
  const owner = await people.create({ name: 'Robin', roles: ['owner'] });
  /**
   * @param {'chat'|'mcp'} source - Where it came from
   * @returns {Promise<string>}
   */
  const lost = async source => {
    const request = await requests.post({
      text: 'Any news?',
      source,
      personId: source === 'chat' ? owner.id : null,
      fromLabel: 'someone',
    });
    await t.store.run(
      "UPDATE requests SET waiting_on = 'human', stale_at = 1, escalation_reason = 'The orchestrator did not answer.' WHERE id = ?",
      [request.id]
    );
    return request.id;
  };
  const message = await lost('chat');
  await lost('mcp');
  const passed = await lost('chat');
  await t.store.run(
    "UPDATE requests SET escalation_reason = 'Needs a person' WHERE id = ?",
    [passed]
  );
  const restored = await requests.restoreOwed();
  assert.equal(restored, 1);
  const pending = await pendingIds();
  assert.deepEqual(pending, [message]);
});

it('answers public npm policy and audited standing questions before a wake', async () => {
  const { settings, requests } = t.services;
  await settings.update(
    'requests',
    {
      standingAnswers: [
        {
          question: 'Where are the reports?',
          answer: 'Inside the reports directory.',
        },
        { question: 'Can I get a deploy token?', answer: 'Do not send this.' },
      ],
    },
    by
  );
  const registry = await post(
    'Is npm ci against the public npm registry allowed?'
  );
  assert.equal(registry.waitingOn, 'none');
  assert.equal(registry.closeReason, 'auto');
  assert.match(registry.replies?.[0]?.text ?? '', /public npm registry/);
  const custom = await post('WHERE are the   reports');
  assert.equal(custom.replies?.[0]?.text, 'Inside the reports directory.');
  const credential = await post('Can I get a deploy token?');
  assert.equal(credential.waitingOn, 'human');
  assert.deepEqual(credential.replies, []);
  const approval = await post('Where are the reports?', { kind: 'approval' });
  assert.equal(approval.waitingOn, 'human');
  assert.ok(approval.approvalRef);
  assert.deepEqual(approval.replies, []);
  const noMatch = await post('Where are the old reports?');
  assert.equal(noMatch.waitingOn, 'agent');
  const handoff = await requests.countGroups();
  assert.deepEqual(handoff, {
    human: 2,
    agent: 1,
    waiting: 3,
    answered: 2,
    closed: 0,
  });
  const audit = await t.services.audit.list({ action: 'request.auto_answer' });
  assert.ok(
    audit.some(
      entry => entry.target === custom.id && entry.data.rule === 'standing:1:1'
    )
  );
});

it('uses approval permissions, refuses self-decision and defaults to no at expiry', async () => {
  const r = await post('Publish?', {
    kind: 'approval',
    options: ['Ship', 'Hold'],
    timeoutSec: 5,
    requesterId: 'caller',
  });
  assert.ok(r.approvalRef);
  const { approvals, requests } = t.services;
  const approval = await approvals.get(r.approvalRef);
  assert.equal(approval.jobId, jobId);
  assert.match(approval.summary, /Ship.*Hold/);
  const pending = await requests.unanswered(0);
  assert.equal(pending.length, 0);
  await assert.rejects(
    approvals.decide(approval.ref, {
      approve: true,
      roles: ['owner'],
      by: 'caller',
      via: 'web',
    }),
    /own approvals/
  );
  await assert.rejects(
    approvals.decide(approval.ref, {
      approve: true,
      roles: [],
      by: 'reader',
      via: 'web',
    }),
    { code: 'E_FORBIDDEN' }
  );
  await assert.rejects(requests.close(r.id, by), { code: 'E_CONFLICT' });
  t.clock.advance(5001);
  await approvals.expireDue();
  const expired = await requests.get(r.id);
  assert.equal(expired.status, 'closed');
  assert.match(expired.replies?.[0]?.text ?? '', /No.*expired/);
  await assert.rejects(requests.reopen(r.id, by), { code: 'E_CONFLICT' });
});

for (const outcome of ['cancel', 'clear', 'succeed', 'fail', 'cleanup']) {
  it(`closes only obsolete job requests on ${outcome}`, async () => {
    const { queue, requests } = t.services;
    const r = await post('Need direction');
    const human = await requests.post({
      source: 'web',
      text: 'Waiting',
      fromLabel: 'Alice',
    });
    const early = await requests.closeObsolete();
    assert.equal(early, 0);
    if (outcome === 'cancel') {
      await queue.cancel(jobId, by);
    } else if (outcome === 'clear') {
      await queue.clear({}, by);
    } else if (outcome === 'cleanup') {
      await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [
        jobId,
      ]);
      await requests.closeObsolete();
    } else {
      const lease = await queue.lease({ nodeId: t.nodeId });
      assert.ok(lease);
      if (outcome === 'succeed') {
        await queue.complete(jobId, lease.leaseToken);
      } else {
        await queue.fail(jobId, lease.leaseToken, {
          retryable: false,
          error: 'failed',
        });
      }
    }
    const closed = await requests.get(r.id);
    assert.equal(closed.closeReason, 'obsolete');
    assert.match(closed.replies?.[0]?.text ?? '', /Obsolete/);
    const open = await requests.listOpen();
    assert.deepEqual(
      open.map(item => item.id),
      [human.id]
    );
    await assert.rejects(post('late'), { code: 'E_CONFLICT' });
  });
}

it('keeps the original owner principal across orchestrator escalation', async () => {
  const { requests, approvals, audit } = t.services;
  const owner = await t.services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const input = {
    text: 'Publish?',
    source: /** @type {const} */ ('web'),
    fromLabel: 'Owner',
    requesterId: owner.id,
    personId: owner.id,
  };
  const direct = await requests.post({ ...input, kind: 'approval' });
  assert.ok(direct.approvalRef);
  const question = await requests.post(input);
  const escalated = await requests.escalate(question.id, input.text, {
    by: 'orchestrator',
    principal: 'token-orch',
  });
  const decision = {
    roles: ['owner'],
    by: 'Renamed owner',
    principal: owner.id,
    via: 'web',
  };
  for (const ref of [direct.approvalRef, escalated.ref]) {
    for (const approve of [true, false]) {
      await assert.rejects(
        approvals.decide(ref, { ...decision, approve }),
        /own approvals/
      );
    }
  }
  await assert.rejects(
    approvals.decide(escalated.ref, {
      ...decision,
      principal: 'token-orch',
      approve: true,
    }),
    /own approvals/
  );
  assert.equal(escalated.requestedBy, input.fromLabel);
  const entries = await audit.list({ action: 'approval.request' });
  assert.ok(
    entries.some(
      entry => entry.target === escalated.ref && entry.actor === 'orchestrator'
    )
  );
  await approvals.decide(escalated.ref, {
    ...decision,
    principal: 'other',
    by: 'Other',
    approve: true,
  });
});

it('leaves branch name conflicts for the orchestrator', async () => {
  const request = await post(
    'The branch name conflicts with another branch. How do I resolve it?'
  );
  assert.equal(request.status, 'open');
  assert.equal(t.eventsOf('request.posted').at(-1)?.data.pending, true);
});

it('uses the verified token even when the caller supplied a label and account', async () => {
  const request = await post('Release?', {
    requesterId: 'original-token',
    fromLabel: 'Alice via token:client',
    accountRef: 'token:other',
  });
  const approval = await t.services.requests.escalate(
    request.id,
    'Release?',
    by
  );
  await assert.rejects(
    t.services.approvals.decide(approval.ref, {
      principal: 'original-token',
      by: 'token:client',
      via: 'mcp',
      roles: ['owner'],
      approve: false,
    }),
    /own approvals/
  );
});
