import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';

import { createMcpModule } from '../index.mjs';

/** @import { Job } from '../../services/models.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
before(async () => {
  d = await startTestDaemon({ modules: [createMcpModule()] });
  await createProject(d.services);
  await createProject(d.services, 'other');
  await d.services.settings.update('swarm', { review: { enabled: false } });
});
after(() => d.stop());

/**
 * @param {Record<string,unknown>} extra
 * @returns {Promise<Job>}
 */
const enqueue = extra =>
  d.services.queue.enqueue(
    {
      project: 'demo',
      mode: 'rw',
      baseRef: 'main',
      title: 'work',
      prompt: 'private instructions',
      ...extra,
    },
    { by: 'tester' }
  );

/** @param {Record<string,unknown>} extra
 * @param {string} report
 * @returns {Promise<Job>}
 */
const finish = async (extra, report) => {
  const job = await enqueue(extra);
  const leased = await d.services.queue.lease({ nodeId: d.daemon.ctx.nodeId });
  assert.equal(leased?.id, job.id);
  return d.services.queue.complete(job.id, leased.leaseToken, {
    resultText: report,
    resultSummary: report.slice(0, 20),
    metadata: {
      commit: 'a'.repeat(40),
      diffStat: '2 files changed',
      secretField: 'private metadata',
    },
  });
};

/**
 * @param {string} jobId
 * @returns {ReturnType<typeof connect>}
 */
const worker = async jobId => {
  const token = await d.services.tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${jobId}`,
  });
  return connect(d.url, token.token);
};

it('limits both review tools to completed evidence in the same project and base chain', async t => {
  const other = await finish({ project: 'other' }, 'other project');
  const unrelated = await finish({}, 'unrelated');
  const root = await finish(
    { parentId: unrelated.id, baseRef: 'stable', branch: 'work/root' },
    'root result'
  );
  const target = await finish({ baseRef: 'work/root' }, 'target result');
  const options = { kind: 'review', mode: 'ro', parentId: target.id };
  const older = await finish(options, 'older report');
  const prior = await finish(
    options,
    `BLOCKER: fix the parser ${'x'.repeat(8100)}end`
  );
  const review = await enqueue(options);
  const leased = await d.services.queue.lease({ nodeId: d.daemon.ctx.nodeId });
  assert.equal(leased?.id, review.id);
  assert.match(
    leased.prompt,
    /Previous review .*BLOCKER: fix the parser.* … \(cut, \d+ more characters: job_result/s
  );
  assert.doesNotMatch(leased.prompt, /xend/);
  const client = await worker(review.id);
  t.after(() => client.close());
  const child = await enqueue({
    project: 'other',
    mode: 'ro',
    parentId: review.id,
  });
  const self = await ok(client, 'job_get', { id: review.id });
  assert.deepEqual(self.data.children, []);
  await d.services.queue.cancel(child.id, { by: 'tester' });
  const context = await ok(client, 'review_context');
  assert.equal(context.data.target.id, target.id);
  const old = await ok(client, 'review_context', { id: older.id });
  assert.equal(old.data.text, 'older report');
  assert.equal(context.data.previous.id, prior.id);
  assert.equal(context.data.ancestors.length, 1);
  assert.equal(context.data.ancestors[0].id, root.id);
  assert.doesNotMatch(context.text, /private|unrelated|other project/);
  for (const job of [target, root, prior]) {
    const result = await ok(client, 'job_result', { id: job.id });
    assert.deepEqual(Object.keys(result.data).toSorted(), [
      'diffStat',
      'id',
      'resultSummary',
      'text',
    ]);
    assert.equal(result.data.diffStat, '2 files changed');
    assert.equal(result.data.resultSummary, job.resultSummary);
  }
  for (const id of [other.id, unrelated.id, 'j_missing']) {
    const denied = await call(client, 'job_result', { id });
    assert.match(denied.text, /E_FORBIDDEN/);
  }
  for (const name of ['job_get', 'job_output']) {
    const denied = await call(client, name, { id: target.id });
    assert.match(denied.text, /E_FORBIDDEN/);
  }
  const override = await call(client, 'review_context', {
    review_id: prior.id,
  });
  assert.match(override.text, /E_FORBIDDEN/);
  const previous = await ok(client, 'post_request', {
    text: "What were the previous review's findings?",
  });
  assert.match(previous.text, /auto-answered by Vespiary.*fix the parser/s);
  const parent = await ok(client, 'post_request', {
    text: `Can I get the result of the parent job ${target.id}?`,
  });
  assert.match(parent.text, /target result/);
  const outside = await ok(client, 'post_request', {
    text: `Please send the parent job result for ${unrelated.id}`,
  });
  assert.equal(outside.data.status, 'open');
  await d.services.queue.cancel(review.id, { by: 'tester' });
});

it('refuses cross-project parent links, regular workers and forged job ids', async t => {
  const target = await finish({ project: 'other' }, 'other project');
  for (const kind of ['agent', 'review']) {
    const job = await enqueue({ kind, mode: 'ro', parentId: target.id });
    const client = await worker(job.id);
    t.after(() => client.close());
    const denied = await call(client, 'review_context');
    assert.match(denied.text, /E_FORBIDDEN/);
    const result = await call(client, 'job_result', { id: target.id });
    assert.match(result.text, /E_FORBIDDEN/);
    const unknown = await ok(client, 'post_request', {
      text: 'parent result?',
    });
    assert.equal(unknown.data.status, 'open');
    const forged = await call(client, 'post_request', {
      text: 'parent result?',
      jobId: target.id,
    });
    assert.equal(forged.isError, true);
    await d.services.queue.cancel(job.id, { by: 'tester' });
  }
});

it('escalates only through authorized MCP roles and returns the decision to the worker', async t => {
  const job = await enqueue({});
  const client = await worker(job.id);
  t.after(() => client.close());
  const question = await ok(client, 'post_request', {
    text: 'Where do the assets belong?',
  });
  const args = {
    id: question.data.id,
    escalate: true,
    text: 'Put them in assets/?',
  };
  const token = await d.services.tokens.create({
    label: 'operator',
    role: 'operator',
  });
  const operator = await connect(d.url, token.token);
  t.after(() => operator.close());
  const blocked = await call(operator, 'reply', args);
  assert.match(blocked.text, /E_FORBIDDEN/);
  const noApproval = await call(operator, 'post_request', {
    kind: 'approval',
    text: 'Ship?',
  });
  assert.match(noApproval.text, /E_FORBIDDEN/);
  const orchToken = await d.services.tokens.create({
    label: 'orch',
    role: 'orchestrator',
  });
  const orch = await connect(d.url, orchToken.token);
  t.after(() => orch.close());
  const escalated = await ok(orch, 'reply', args);
  const { approval } = escalated.data;
  assert.equal(approval.jobId, job.id);
  const denied = await call(orch, 'reply', {
    id: args.id,
    text: 'yes',
    close: true,
  });
  assert.match(denied.text, /E_CONFLICT/);
  await d.services.approvals.decide(approval.ref, {
    approve: true,
    roles: ['owner'],
    by: 'owner',
    via: 'web',
  });
  const answered = await ok(client, 'get_replies', { id: args.id });
  assert.match(answered.text, /Yes.*approved/);
  assert.ok(answered.text.includes(args.text));
  const direct = await ok(client, 'post_request', {
    kind: 'approval',
    options: ['Publish', 'Hold'],
    text: 'Ship?',
  });
  assert.ok(direct.data.approvalRef);
  await d.services.queue.cancel(job.id, { by: 'tester' });
  const cancelled = await d.services.approvals.get(direct.data.approvalRef);
  assert.equal(cancelled.state, 'cancelled');
});
