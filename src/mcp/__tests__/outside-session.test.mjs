import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { CLAIM_PREFIX } from '#orchestrator/constants.mjs';
import { noteConversation } from '#services/issues/outside-session.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

import { followupTools } from '../tools/followups.mjs';
import { issueTools } from '../tools/issues.mjs';
import { queueTools } from '../tools/queue.mjs';
import { spawnTools } from '../tools/spawn.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

const tools = [...followupTools, ...issueTools, ...queueTools, ...spawnTools];

it('holds what an orchestrator queues after it closed the request under which it read outside text', async () => {
  await using fixture = await createTestServices({
    issueProvider: async project => ({
      ...issueProvider(project),
      writers: async () => null,
    }),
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
    text: 'Read the issue',
  });
  await services.leases.acquire(
    `${CLAIM_PREFIX}request:${request.id}`,
    'main',
    60_000
  );
  const token = await services.tokens.create({
    label: 'orchestrator',
    role: 'orchestrator',
    scope: 'orchestrator',
  });
  await services.memories.grant(token.id);
  /** @type {ToolCall} */
  const call = {
    ctx: /** @type {ToolCall['ctx']} */ (/** @type {unknown} */ ({ clock })),
    log: createLogger({ level: 'silent' }),
    services,
    actor: { by: 'token:orchestrator', principal: 'orchestrator' },
    auth: {
      actor: 'token:orchestrator',
      principal: 'orchestrator',
      role: 'orchestrator',
      via: 'token',
      tokenId: token.id,
      scope: 'orchestrator',
    },
  };
  /**
   * @param {string} name - Tool name
   * @param {Record<string, unknown>} args - JSON arguments
   * @returns {Promise<ToolResult>} Its result
   */
  const run = (name, args) => {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool);

    return tool.run(tool.input.parse(args), call);
  };
  const source = await services.queue.enqueue(
    { project: project.id, title: 'Source', prompt: 'x' },
    { by: 'cli' }
  );
  /**
   * @param {string} problem - A bug noticed
   * @returns {Promise<unknown>} The rule it was filed under
   */
  const filed = async problem => {
    const answer = await run('followups_add', {
      project: project.id,
      file: 'src/queue.mjs',
      symbol: problem,
      class: 'wrong-result',
      severity: 'medium',
      problem,
    });

    return answer.data.rule;
  };
  await noteConversation(services.kv.set, 'main', clock.now());

  const before = await filed('before');
  clock.advance(1);
  const read = await run('issue_lookup', {
    project: project.id,
    ref: '#12',
    request_id: request.id,
  });
  await services.requests.close(request.id, { by: 'token:orchestrator' });
  await run('queue_enqueue', {
    project: project.id,
    title: 'Enqueued',
    prompt: 'x',
  });
  await run('job_create_followup', {
    from_job: source.id,
    title: 'Followed',
    prompt: 'x',
  });
  await run('job_split', {
    job: source.id,
    parts: [{ title: 'Split', prompt: 'x' }],
  });

  const after = await filed('after');
  clock.advance(1);
  await noteConversation(services.kv.set, 'main', clock.now());
  await run('queue_enqueue', {
    project: project.id,
    title: 'Renewed',
    prompt: 'x',
  });
  const renewed = await filed('renewed');

  const jobs = await services.jobs.list({ limit: 10 });
  const marks = Object.fromEntries(
    jobs.map(job => [job.title, job.metadata.issueTask])
  );
  assert.equal(read.data.outside, true);
  assert.deepEqual(marks, {
    Source: undefined,
    Enqueued: 'held',
    Followed: 'held',
    Split: 'held',
    Renewed: undefined,
  });
  // What an orchestrator files after reading waits for a person.
  assert.deepEqual(
    [before, after, renewed],
    ['noticed', 'outside-report', 'noticed']
  );
});
