import { againBody } from '#api/routes/queue-again.mjs';
import { cancelBody, clearBody } from '#api/routes/queue-controls.mjs';
import { rerunBody } from '#api/routes/queue-enqueue.mjs';
import { nodeBody } from '#api/routes/queue-node.mjs';
import { moveBody, priorityBody } from '#api/routes/queue-order.mjs';
import { listQuery } from '#api/routes/queue.mjs';
import { idParams } from '#api/validation.mjs';
import { enqueueSchema } from '#services/queue/enqueue.mjs';
import { modelPatchSchema, modelSchema } from '#services/queue/model.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, ORCHESTRATOR, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const HELD =
  'A job the orchestrator queues while a remote runner\'s request is open is parked behind a `runner.job` approval (see "Jobs that follow a runner\'s request need approval" in the runners guide).';

/**
 * Resume and retry accept account overrides.
 *
 * @param {'park' | 'resume' | 'retry'} action - The control
 * @param {string} summary - What it does
 * @param {string} [description] - What else to know
 * @returns {Operation} The operation
 */
const control = (action, summary, description) => ({
  method: 'POST',
  path: `${V1}/jobs/:id/${action}`,
  id: `${action}Job`,
  tag: 'Queue',
  deprecated: action !== 'park',
  summary:
    action === 'park' ? summary : `${summary} (deprecated, use run-again)`,
  ...(description ? { description } : {}),
  roles: ADMIN,
  action: 'queue',
  params: idParams,
  body: action === 'park' ? 'none' : rerunBody,
});

const RELEASES =
  'From an admin, it also releases a job held for a runner approval.';

/** @type {Operation[]} */
export const QUEUE_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/queue`,
    id: 'listQueue',
    tag: 'Queue',
    summary: 'List the queue',
    description:
      'Leased and running jobs, then queued ones in scheduling order, then parked ones. Jobs run by priority (highest first), then rank, then age. The scheduler skips queued reviews marked `reviewStopped` until somebody extends the series. `q` keeps the jobs whose title, prompt, id or branch contains the text, ignoring case; positions stay those in the whole queue. Pass `next` as `after` with the same filters and `limit` to continue. `total` counts all matches and `waiting` counts queued matches (parked for the parked filter). `held.total` counts queued matches blocked by scheduling constraints across all pages. `held.reasons` gives counts by reason, and `held.until` when the first usage limit holding them resets, if it is known. `held.waiting` names up to five jobs that wait for one node: `signedOut` when their provider is signed out there, `bound` when their work is saved only there, and `movable` when another node could run them. `view=summary` leaves out the same fields as for `GET /jobs`. An unchanged `If-None-Match` is a 304.',
    roles: READ,
    projects: 'scoped',
    query: listQuery,
  },
  {
    method: 'POST',
    path: `${V1}/queue`,
    id: 'enqueueJob',
    tag: 'Queue',
    summary: 'Queue a job',
    description: `Without baseRef, a job with parent, followUpOf or parentId is for the same branch as that job, and work that changes files is refused when that branch is not known. Reviews default to ro. With parentId, reviews use a detached checkout of the recorded commit and reject mode rw or an output branch. ${HELD} A dashboard session that is not an owner's queues in its person's projects only, and may not set \`accountId\`, \`nodeAffinity\`, \`labels\`, \`gpu\`, \`cpu\`, \`parentId\` or \`metadata\`.`,
    roles: ORCHESTRATOR,
    action: 'queue',
    body: enqueueSchema,
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/queue/clear`,
    id: 'clearQueue',
    tag: 'Queue',
    summary: 'Cancel every queued or parked job',
    description:
      'The optional project must be an ID. Send preview=true for count, expected and items (the titles and states of up to 100 matching jobs), then include expected without preview to reject changes to the matching jobs (409).',
    roles: ADMIN,
    person: 'may `operate` in the project, or in every project to clear all',
    body: clearBody,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/cancel`,
    id: 'cancelJob',
    tag: 'Queue',
    summary: 'Cancel a job',
    description: 'A queued, leased, running or parked job.',
    roles: ADMIN,
    person: 'may `operate` in its project',
    action: 'queue',
    params: idParams,
    body: cancelBody,
  },
  control('park', 'Park a job'),
  control('resume', 'Resume a parked or cancelled job', RELEASES),
  control('retry', 'Retry a job', RELEASES),
  {
    method: 'POST',
    path: `${V1}/jobs/:id/run-again`,
    id: 'runAgain',
    tag: 'Queue',
    summary: 'Run again',
    description: `Returns mode and job. Parked jobs and cancellations while waiting are resumed in place (resumed). Failed jobs and other cancellations with attempts left go to the back of their priority (retried). Otherwise a new job is queued (new). Successful jobs start from the current tip of the branch they were for. Set sameCommit to use the recorded base commit instead. Set startFresh to ignore unfinished edits from a stopped job. ${HELD} ${RELEASES}`,
    roles: ORCHESTRATOR,
    action: 'queue',
    params: idParams,
    body: againBody,
  },
  {
    method: 'POST',
    deprecated: true,
    path: `${V1}/jobs/:id/rerun`,
    id: 'rerunJob',
    tag: 'Queue',
    summary:
      'Queue a finished job again as a new job (deprecated, use run-again)',
    description: `Copies the project, title, prompt, kind, parent, provider, model, effort, account, mode, base ref, labels, node, CPU settings, priority and attempts of a succeeded, failed or cancelled job, but not its metadata; \`metadata.rerunOf\` names the original. It keeps a branch the original asked for, but not the \`vespiary/<id>\` (or \`vespiary-<id>\`) branch the executor named after the original, so the new job starts on its own branch. It can recover unfinished edits on the same node. A parent deleted from the history since is dropped. Unlike a retry, the original keeps its state, output and result. The MCP tool \`job_rerun\` uses Automatic unless an account is specified.

${HELD} A job held for such an approval that was never granted can be rerun only by an admin.`,
    roles: ORCHESTRATOR,
    action: 'queue',
    params: idParams,
    body: rerunBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/move`,
    id: 'moveJob',
    tag: 'Queue',
    summary: 'Move a job up or down the queue',
    description:
      'Moving a job past a job of another priority gives it that priority.',
    roles: ADMIN,
    action: 'queue',
    params: idParams,
    body: moveBody,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/model`,
    id: 'setJobModel',
    tag: 'Queue',
    summary: "Set a job's model",
    roles: ADMIN,
    action: 'queue',
    params: idParams,
    body: modelSchema,
  },
  {
    method: 'PATCH',
    path: `${V1}/jobs/:id/model`,
    id: 'patchJobModel',
    tag: 'Queue',
    summary: "Change fields of a queued job's target",
    description:
      'If-Match accepts the job updatedAt value. A stale revision returns 409 and the current target.',
    roles: ADMIN,
    action: 'queue',
    params: idParams,
    body: modelPatchSchema,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/node`,
    id: 'setJobNode',
    tag: 'Queue',
    summary: 'Choose the node of a waiting job',
    description:
      'For a queued or parked job. `null` lets any node take it. The choice stays until somebody changes it. A model the job had only because its old node prefers it is replaced. A job whose work is saved only on its node cannot leave it (409).',
    roles: ADMIN,
    person: 'may `operate` in every project',
    params: idParams,
    body: nodeBody,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/priority`,
    id: 'setJobPriority',
    tag: 'Queue',
    summary: "Set a job's priority",
    headers: [
      {
        name: 'If-Match',
        description:
          'The job updatedAt value. A stale revision returns 409 and the current priority.',
      },
    ],
    roles: ADMIN,
    action: 'queue',
    params: idParams,
    body: priorityBody,
  },
];
