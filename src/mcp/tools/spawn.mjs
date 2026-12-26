import { z } from 'zod';

import { jobFor, assertCanReadJob } from '#api/auth/guard.mjs';
import { forbidden } from '#core/errors.mjs';
import { enqueueWatched } from '#runners/hold.mjs';
import { enqueueSchema } from '#services/queue/manage.mjs';
import { policy } from '#services/queue/relations.mjs';

import { jobId } from './input-schemas.mjs';
import { assertNoUnauthorizedAsk } from './request-checks.mjs';
import { defineTool, audit, result } from './shared.mjs';

const { title, prompt, mode, priority, provider, model, reason, dependsOn } =
  enqueueSchema.shape;
const part = z.strictObject({
  title,
  prompt,
  mode,
  priority,
  provider,
  model,
  reason,
  depends_on: dependsOn,
});
const configurable = part.extend({
  account_id: enqueueSchema.shape.accountId,
  account_failover: enqueueSchema.shape.accountFailover,
});
const annotations = { destructiveHint: false, openWorldHint: true };

/** A worker's jobs are its job's, for the person that one is for. The agent's
 * own token must not take that person's place.
 * @param {import('../types.d.ts').ToolCall} call - Authenticated tool call
 * @param {import('#services/types.d.ts').Job} job - The job that asks
 */
const workerActor = (call, job) => ({
  ...call.actor,
  by: `job:${job.id}`,
  tokenId: undefined,
  personId: job.requesterPersonId,
});

/** @param {import('../types.d.ts').ToolCall} call - Authenticated tool call
 * @param {string} origin - Source
 * @param {z.output<typeof configurable>[]} parts - Requested work
 * @param {boolean} follow - Independent work */
async function spawn(call, origin, parts, follow) {
  const { services, auth } = call;
  assertCanReadJob(auth, origin);
  const job = await services.jobs.get(origin);
  const project = await services.projects.get(job.projectId);
  const swarm = await services.settings.get('swarm');
  const limits = policy(project, swarm.spawn);
  const worker = auth.role === 'agent';
  await authorizeSpawn(call, job, project.id);
  const actor = worker ? workerActor(call, job) : call.actor;
  const created = [];
  for (const { depends_on, account_id, account_failover, ...fields } of parts) {
    if (worker) {
      checkScope(job, fields);
    }
    const input = {
      ...fields,
      accountId: account_id,
      accountFailover: account_failover,
      project: project.id,
      dependsOn: depends_on,
      ...(follow ? { followUpOf: origin } : { parent: origin }),
      ...(worker && {
        mode: fields.mode ?? job.mode,
        provider: provider.parse(job.provider),
        metadata: { providerLocked: true },
        model: fields.model ?? job.model,
        accountId: job.accountId,
        accountFailover: job.metadata.accountFailover === true,
        nodeAffinity: job.nodeAffinity,
      }),
    };
    let entry;
    if (worker && limits.requireApproval) {
      entry = await services.runners.holdJob(input, actor, {
        requestIds: [],
        timeoutSec: 3600,
        spawn: origin,
      });
    } else {
      entry = await enqueueWatched(services, input, actor);
    }
    await audit(call, 'job.spawn', entry.job.id, {
      origin,
      reason: fields.reason ?? fields.title,
      follow,
      approvalRef: entry.approvalRef,
    });
    created.push({
      id: entry.job.id,
      state: entry.job.state,
      approvalRef: entry.approvalRef,
    });
  }
  return result(JSON.stringify(created), { created });
}

/** @param {import('../types.d.ts').ToolCall} call - Caller
 * @param {import('#services/types.d.ts').Job} job - Origin
 * @param {string} project - Project id */
async function authorizeSpawn(call, job, project) {
  if (call.auth.role === 'agent') {
    const assigned = await call.services.memories.assigned(call.auth.tokenId);
    if (!assigned || job.state !== 'running') {
      throw forbidden('Only assigned running workers may spawn');
    }
  } else if (call.auth.role !== 'admin') {
    await assertNoUnauthorizedAsk(call, project);
  }
}

export const spawnTools = [
  defineTool({
    name: 'job_spawn',
    title: 'Spawn work',
    description:
      'Create a sub-job or independent follow-up from this running job. Approval may be required.',
    access: 'agent',
    annotations,
    input: part.extend({ kind: z.enum(['sub', 'followup']) }),
    /** @param input - Work
     * @param call - Caller
     */
    run(input, call) {
      const { kind, ...args } = input;
      const origin = jobFor(call.auth, undefined);
      if (!origin || call.auth.role !== 'agent') {
        throw forbidden('Running worker required');
      }
      return spawn(call, origin, [args], kind === 'followup');
    },
  }),
  defineTool({
    name: 'job_create_followup',
    title: 'Create follow-up job',
    description: 'Queue independent work in the source project.',
    access: 'orchestrator',
    annotations,
    input: configurable.extend({ from_job: jobId }),
    /** @param input - Work
     * @param call - Caller
     */
    run(input, call) {
      const { from_job, ...args } = input;
      return spawn(call, from_job, [args], true);
    },
  }),
  defineTool({
    name: 'job_split',
    title: 'Split into sub-jobs',
    description: 'Queue related parts in the same project.',
    access: 'orchestrator',
    annotations,
    input: z.strictObject({
      job: jobId,
      parts: z.array(configurable).min(1).max(100),
    }),
    /** @param args - Work
     * @param call - Caller */
    run(args, call) {
      // A refused part must not leave the parts before it queued.
      return call.services.kv.transaction(() =>
        spawn(call, args.job, args.parts, false)
      );
    },
  }),
];

/** @param {import('#services/types.d.ts').Job} job - Worker
 * @param {Omit<z.output<typeof part>,'depends_on'>} fields - Hints */
function checkScope(job, fields) {
  if (
    (fields.provider && fields.provider !== job.provider) ||
    (fields.mode === 'rw' && job.mode === 'ro')
  ) {
    throw forbidden('Cannot expand worker scope');
  }
}
