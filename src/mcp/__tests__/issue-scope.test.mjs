import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { CLAIM_PREFIX } from '#orchestrator/constants.mjs';
import { ISSUE_REQUESTS_NAMESPACE } from '#services/constants.mjs';
import { noteConversation } from '#services/issues/outside-session.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

import { issueTools } from '../tools/issues.mjs';
import { queueTools } from '../tools/queue.mjs';
import { spawnTools } from '../tools/spawn.mjs';

/** @import { ToolResult } from '../types.d.ts' */
/** @import {JobLinks} from '#services/issues/types.d.ts' */
/** @import {ToolCall} from '../types.d.ts' */

it('requires verified attribution for issue actions and an owner decision for forge writes', async () => {
  /** @type {string[]} */
  const writes = [];
  await using fixture = await createTestServices({
    issueProvider: async project => issueProvider(project, writes),
  });
  const { services, clock } = fixture;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    providerOverrides: { issues: { writes: true, comments: 'send' } },
  });
  const owner = await services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const member = await services.people.create({
    name: 'Member',
    roles: ['member'],
  });
  // Reads nothing and hears nothing: nobody else may lose anything by that.
  await services.people.create({ name: 'Off', groups: [] });
  const request = await services.requests.post({
    source: 'chat',
    fromLabel: 'chat',
    personId: owner.id,
    text: 'Change issue',
  });
  const other = await services.requests.post({
    source: 'chat',
    fromLabel: 'chat',
    personId: member.id,
    text: 'Read issue',
  });
  const unrelated = await services.requests.post({
    source: 'chat',
    fromLabel: 'chat',
    personId: owner.id,
    text: 'Other request',
  });
  const token = await services.tokens.create({
    label: 'main',
    role: 'orchestrator',
    scope: 'orchestrator',
  });
  await services.memories.grant(token.id);
  for (const id of [request.id, other.id]) {
    await services.leases.acquire(
      `${CLAIM_PREFIX}request:${id}`,
      'main',
      60_000
    );
  }
  await services.leases.acquire(
    `${CLAIM_PREFIX}request:${unrelated.id}`,
    'other',
    60_000
  );
  const job = await services.queue.enqueue(
    {
      project: project.id,
      title: 'Linked',
      prompt: 'Do it',
    },
    { by: 'cli' }
  );
  const log = createLogger({ level: 'silent' });
  /** @type {ToolCall} */
  const call = {
    ctx: /** @type {ToolCall['ctx']} */ (/** @type {unknown} */ ({ clock })),
    log,
    services,
    actor: { by: 'token:main' },
    auth: {
      actor: 'token:main',
      role: 'orchestrator',
      via: 'token',
      tokenId: token.id,
      scope: 'orchestrator',
    },
  };
  /**
   * Run the same validation used by the registered MCP tool.
   * @param {string} name - Tool name
   * @param {Record<string, unknown>} args - JSON arguments
   * @returns {Promise<ToolResult>}
   */
  const run = async (name, args) => {
    const tool = [...issueTools, ...queueTools].find(
      item => item.name === name
    );
    assert.ok(tool);
    return tool.run(tool.input.parse(args), call);
  };
  const locator = { project: project.id, number: '12', wait_sec: 0 };
  const cases = [
    { name: 'issue_lookup', args: { project: project.id, ref: '#12' } },
    { name: 'issue_update', args: { ...locator, patch: { state: 'closed' } } },
    { name: 'issue_comment', args: { ...locator, body: 'Approved comment' } },
    { name: 'job_link_issue', args: { job_id: job.id, ref: '#12' } },
    {
      name: 'queue_enqueue',
      args: {
        project: project.id,
        title: 'Link',
        prompt: 'Do it',
        links: { issues: ['#12'] },
      },
    },
  ];
  for (const { name, args } of cases) {
    await assert.rejects(run(name, args), { code: 'E_FORBIDDEN' });
    await assert.rejects(run(name, { ...args, request_id: unrelated.id }), {
      code: 'E_FORBIDDEN',
    });
  }
  const visible = await run('issue_lookup', {
    project: project.id,
    ref: '#12',
    request_id: other.id,
  });
  assert.equal(visible.data.key, '12');
  await assert.rejects(
    run('job_link_issue', { job_id: job.id, ref: '#12', request_id: other.id }),
    { code: 'E_NOT_FOUND' }
  );
  const update = { ...locator, patch: { state: 'closed' } };
  await assert.rejects(
    run('issue_update', { ...update, request_id: other.id }),
    { code: 'E_FORBIDDEN' }
  );

  const args = { ...update, request_id: request.id };
  const proposed = await run('issue_update', args);
  assert.equal(proposed.data.status, 'pending');
  assert.deepEqual(writes, []);
  const ref = String(proposed.data.ref);
  await assert.rejects(
    services.approvals.decide(ref, {
      by: 'Member',
      roles: ['approver'],
      principal: member.id,
      approve: true,
      via: 'socket',
    }),
    { code: 'E_FORBIDDEN' }
  );
  await services.approvals.decide(ref, {
    by: 'Owner',
    roles: ['owner'],
    principal: owner.id,
    approve: true,
    via: 'socket',
  });
  await run('issue_update', { ...args, approval_ref: ref });
  assert.deepEqual(writes, ['update:12:closed']);

  const attributed = await run('queue_enqueue', {
    project: project.id,
    title: 'Link from chat',
    prompt: 'Do it',
    links: { issues: ['#12'] },
    request_id: other.id,
  });
  const { id: attributedId } = /** @type {{id:string}} */ (attributed.data.job);
  const added = await run('job_link_issue', {
    job_id: attributedId,
    ref: '#13',
    request_id: other.id,
  });
  const { issues } = /** @type {JobLinks} */ (added.data.links);
  assert.equal(issues.length, 2);
  assert.ok(issues.every(issue => issue.authorized === false));
  await services.queue.cancel(attributedId, { by: 'cli' });
  await services.jobs.remove({ ids: [attributedId] }, { by: 'cli' });
  const attribution = await services.kv.get(
    ISSUE_REQUESTS_NAMESPACE,
    attributedId
  );
  assert.equal(attribution, undefined);
});

it('holds the work of a request under which outside text was looked up', async () => {
  await using fixture = await createTestServices({
    issueProvider: async project => issueProvider(project),
  });
  const { services, clock } = fixture;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const owner = await services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const request = await services.requests.post({
    source: 'chat',
    fromLabel: 'chat',
    personId: owner.id,
    text: 'What does #12 ask for?',
  });
  const token = await services.tokens.create({
    label: 'main',
    role: 'orchestrator',
    scope: 'orchestrator',
  });
  await services.memories.grant(token.id);
  await services.leases.acquire(
    `${CLAIM_PREFIX}request:${request.id}`,
    'main',
    60_000
  );
  const lookup = issueTools.find(tool => tool.name === 'issue_lookup');
  assert.ok(lookup);
  const call = /** @type {ToolCall} */ (
    /** @type {unknown} */ ({
      auth: {
        role: 'orchestrator',
        scope: 'orchestrator',
        tokenId: token.id,
        actor: 'orchestrator:main',
      },
      services,
      ctx: { clock, log: createLogger({ level: 'silent' }) },
    })
  );

  const found = await lookup.run(
    { ref: '#12', project: project.id, request_id: request.id },
    call
  );
  const job = await services.queue.enqueue(
    { project: project.id, title: 'x', prompt: 'x' },
    { by: 'orchestrator:main', issueRequestId: request.id }
  );

  const said = JSON.stringify(found);
  assert.match(said, /not on Vespiary/);
  assert.doesNotMatch(said, /Recent comment/);
  assert.equal(job.metadata.issueTask, 'held');

  // These tools name no request, and an agent can leave it out of any other.
  const main = {
    by: 'token:main',
    principal: 'orchestrator',
    tokenId: token.id,
  };
  const spawning = /** @type {ToolCall} */ ({ ...call, actor: main });
  /**
   * @param {string} name - A tool
   * @param {Record<string, unknown>} args - What it is asked
   * @returns {Promise<unknown>} The marks of the jobs it queued
   */
  const marked = async (name, args) => {
    const tool = spawnTools.find(item => item.name === name);
    assert.ok(tool);
    const answer = await tool.run(/** @type {any} */ (args), spawning);
    const { created } = /** @type {{ created: { id: string }[] }} */ (
      answer.data
    );
    const made = await services.jobs.get(String(created[0]?.id));

    return made.metadata.issueTask;
  };
  const source = await services.queue.enqueue(
    { project: project.id, title: 'plain', prompt: 'x' },
    { by: 'cli' }
  );
  const part = { title: 'part', prompt: 'x' };
  const followUp = { from_job: source.id, ...part };
  const split = { job: source.id, parts: [part] };

  const followed = await marked('job_create_followup', followUp);
  const parted = await marked('job_split', split);
  const unnamed = await services.queue.enqueue(
    { project: project.id, ...part },
    main
  );
  const theirs = await services.queue.enqueue(
    { project: project.id, ...part },
    { by: `person:${owner.id}` }
  );
  await services.requests.close(request.id, { by: 'cli' });
  const after = await marked('job_create_followup', followUp);
  clock.advance(1);
  await noteConversation(services.kv.set, 'main', clock.now());
  const renewed = await marked('job_create_followup', followUp);

  assert.equal(source.metadata.issueTask, undefined);
  assert.deepEqual([followed, parted], ['held', 'held']);
  assert.equal(unnamed.metadata.issueTask, 'held');
  assert.equal(theirs.metadata.issueTask, undefined);
  assert.equal(after, 'held');
  assert.equal(renewed, undefined);
});

it('holds the work of a request under which an outside issue was linked', async () => {
  await using fixture = await createTestServices({
    issueProvider: async project => issueProvider(project),
  });
  const { services, clock } = fixture;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const owner = await services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const request = await services.requests.post({
    source: 'chat',
    fromLabel: 'chat',
    personId: owner.id,
    text: 'Link #12',
  });
  const token = await services.tokens.create({
    label: 'main',
    role: 'orchestrator',
    scope: 'orchestrator',
  });
  await services.memories.grant(token.id);
  await services.leases.acquire(
    `${CLAIM_PREFIX}request:${request.id}`,
    'main',
    60_000
  );
  const link = issueTools.find(tool => tool.name === 'job_link_issue');
  assert.ok(link);
  const call = /** @type {ToolCall} */ (
    /** @type {unknown} */ ({
      auth: {
        role: 'orchestrator',
        scope: 'orchestrator',
        tokenId: token.id,
        actor: 'orchestrator:main',
      },
      services,
      ctx: { clock, log: createLogger({ level: 'silent' }) },
    })
  );
  const job = await services.queue.enqueue(
    { project: project.id, title: 'x', prompt: 'x' },
    { by: 'orchestrator:main', issueRequestId: request.id }
  );
  const next = { project: project.id, title: 'y', prompt: 'y' };
  const before = await services.queue.enqueue(next, {
    by: 'orchestrator:main',
    principal: 'orchestrator',
  });

  const linked = await link.run(
    { job_id: job.id, ref: '#12', request_id: request.id },
    call
  );
  const after = await services.queue.enqueue(next, {
    by: 'orchestrator:main',
    principal: 'orchestrator',
  });

  assert.equal(linked.data.outside, true);
  assert.match(JSON.stringify(linked), /not on Vespiary/);
  assert.equal(before.metadata.issueTask, undefined);
  assert.equal(after.metadata.issueTask, 'held');
});
