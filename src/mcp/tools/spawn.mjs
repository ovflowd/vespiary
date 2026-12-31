import { z } from 'zod';

import { jobFor, assertCanReadJob } from '#api/auth/guard.mjs';
import { counted } from '#api/routes/queue-again.mjs';
import { forbidden } from '#core/errors.mjs';
import { enqueueWatched } from '#runners/hold.mjs';
import { enqueueSchema } from '#services/queue/enqueue.mjs';
import { policy } from '#services/queue/relations.mjs';

import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { jobId } from './input-schemas.mjs';
import { assertNoUnauthorizedAsk } from './request-checks.mjs';
import { result } from './result.mjs';

/** @import { ToolResult } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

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
// Not for a worker: its jobs stay on the branch its own job is for.
const configurable = part.extend({
  base_ref: enqueueSchema.shape.baseRef.describe(
    'branch the work is for (default: the one the source job is for)'
  ),
  account_id: enqueueSchema.shape.accountId,
  account_failover: enqueueSchema.shape.accountFailover,
});
const annotations = { destructiveHint: false, openWorldHint: true };

/** A worker's jobs are its job's, for the person that one is for. The agent's
 * own token must not take that person's place.
 * @param {ToolCall} call - Authenticated tool call
 * @param {Job} job - The job that asks
 * @returns {{ principal?: string; by: string; worker: string; tokenId: undefined; personId: string | undefined; }} The actor the spawned job is queued as.
 */
const workerActor = (call, job) => ({
  ...call.actor,
  by: `job:${job.id}`,
  worker: job.id,
  tokenId: undefined,
  personId: job.requesterPersonId,
});

/** @param {ToolCall} call - Authenticated tool call
 * @param {string} origin - Source
 * @param {z.output<typeof configurable>[]} parts - Requested work
 * @param {boolean} follow - Independent work
 * @returns {Promise<ToolResult>} The outcome for the requested jobs.
 */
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
  for (const wanted of parts) {
    const { depends_on, account_id, account_failover, base_ref, ...fields } =
      wanted;
    if (worker) {
      checkScope(job, fields);
    }
    const input = {
      ...fields,
      accountId: account_id,
      accountFailover: account_failover,
      project: project.id,
      dependsOn: depends_on,
      baseRef: base_ref,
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
      baseRef: entry.job.baseRef,
      approvalRef: entry.approvalRef,
    });
  }
  return result(JSON.stringify(created), { created });
}

/** @param {ToolCall} call - Caller
 * @param {Job} job - Origin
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

const jobSpawnInput = part.extend({ kind: z.enum(['sub', 'followup']) });

const jobCreateFollowupInput = configurable.extend({ from_job: jobId });

const jobSplitInput = z.strictObject({
  job: jobId,
  parts: z.array(configurable).min(1).max(100),
});

export const spawnTools = [
  defineTool({
    name: 'job_spawn',
    title: 'Spawn work',
    description:
      'Create a sub-job or independent follow-up from this running job. Approval may be required.',
    access: 'agent',
    annotations,
    input: jobSpawnInput,
    /** @param {z.output<typeof jobSpawnInput>} input - Work
     * @param {ToolCall} call - Caller
     * @returns {Promise<ToolResult>} The outcome for jobs linked to the current job.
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
    input: jobCreateFollowupInput,
    /** @param {z.output<typeof jobCreateFollowupInput>} input - Work
     * @param {ToolCall} call - Caller
     * @returns {Promise<ToolResult>} The outcome for work queued independently of the current job.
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
    input: jobSplitInput,
    /** @param {z.output<typeof jobSplitInput>} args - Work
     * @param {ToolCall} call - Caller
     * @returns {Promise<ToolResult>} The split outcome for the source job.
     */
    run(args, call) {
      // A refused part must not leave the parts before it queued.
      const writes = args.parts.some(one => one.mode !== 'ro');
      return counted(call, writes ? args.job : undefined, () =>
        call.services.kv.transaction(() =>
          spawn(call, args.job, args.parts, false)
        )
      );
    },
  }),
];

/** @param {Job} job - Worker
 * @param {Omit<z.output<typeof part>,'depends_on'>} fields - Hints */
function checkScope(job, fields) {
  if (
    (fields.provider && fields.provider !== job.provider) ||
    (fields.mode === 'rw' && job.mode === 'ro')
  ) {
    throw forbidden('Cannot expand worker scope');
  }
}
