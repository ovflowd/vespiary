import { conflict, invalid } from '#core/errors.mjs';
import { forUpdate } from '#store/sql.mjs';

import { FINISHED_STATES } from './constants.mjs';
import { toJob } from './job-model.mjs';
import { lockJob } from './queue/rows.mjs';
import { autoAnswer } from './request-autoanswer.mjs';
import { MISSED, missedFollowUp } from './request-follow-up.mjs';
import { alertBlocker } from './request-maintenance.mjs';
import { reply } from './request-thread.mjs';

/** @import { postSchema } from './requests.mjs' */
/** @import { output } from 'zod' */
/** @import { RequestDeps, Actor } from './types.d.ts' */
/** @import { Approval } from './types.d.ts' */
/** @typedef {output<typeof postSchema>} Post */

/**
 * Serialize a worker post against cancellation and completion.
 * @param {RequestDeps} deps - Services
 * @param {Post} data - Validated input with server-selected job id
 * @param {'agent'|'human'} waitingOn - Queue
 * @returns {Promise<{ rule: string, text: string } | null>} The automatic
 * answer, or null to ask somebody
 */
export const prepare = async (deps, data, waitingOn) => {
  if (data.kind !== 'approval' && (data.options || data.timeoutSec)) {
    throw invalid('options and timeout require an approval');
  }
  if (!data.jobId) {
    return null;
  }
  const row = await lockJob(deps, data.jobId);
  if (FINISHED_STATES.includes(row.state)) {
    throw conflict('job is no longer active');
  }
  if (data.kind !== 'question' || waitingOn === 'human') {
    return null;
  }
  return autoAnswer(deps, toJob(row), data.text);
};

/**
 * Bind the approval to its original requester and job.
 * @param {RequestDeps} deps - Services
 * @param {string} id - Thread
 * @param {Pick<Post,'text'|'fromLabel'|'requesterId'|'options'|'jobId'|'timeoutSec'>} data - Decision
 * @param {Actor} [escalator] - Who proposed the answer
 * @returns {Promise<Approval>} The owner's approval
 */
const askOwner = async (deps, id, data, escalator) => {
  const [yes, no] = data.options ?? ['Approve', 'Deny'];
  const summary = `${data.text}\nYes — ${yes}. No — ${no} (default on expiry).`;
  if (summary.length > 2000) {
    throw invalid('approval with options must fit in 2000 characters');
  }
  const approval = await deps.approvals.create(
    {
      kind: 'request',
      summary,
      requestedBy: data.fromLabel,
      requesterId: data.requesterId,
      detail: { requestId: id, yes, no, default: 'no' },
      jobId: data.jobId,
      timeoutSec: data.timeoutSec,
    },
    { escalatedBy: escalator?.principal ?? escalator?.by }
  );
  await deps.store.run(
    "UPDATE requests SET kind = 'approval', waiting_on = 'human', updated_at = ?, approval_ref = ? WHERE id = ?",
    [deps.clock.now(), approval.ref, id]
  );
  await deps.audit.record({
    actor: escalator?.by ?? data.fromLabel,
    via: 'daemon',
    action: 'approval.request',
    target: approval.ref,
    data: { requestId: id },
  });
  return approval;
};

/**
 * Escalate a waiting question without granting the orchestrator decision rights.
 * @param {RequestDeps} deps - Services
 * @param {string} id - Request
 * @param {string} text - Proposed decision
 * @param {Actor} actor - Authenticated sender
 * @returns {Promise<Approval>} The approval that was
 * opened
 */
export const escalate = async (deps, id, text, actor) => {
  const opened = await deps.tx.run(async () => {
    const row = await deps.store.get(
      `SELECT * FROM requests WHERE id = ?${forUpdate(deps.store)}`,
      [id]
    );
    if (row?.status !== 'open' || row.kind === 'approval') {
      throw conflict('expected an open question or blocker');
    }
    if (!row.requester_id) {
      throw conflict(
        'original requester unknown. Ask them to post a new request'
      );
    }
    const untold = await missedFollowUp(deps, row, { agentOnly: true });
    if (untold) {
      return null;
    }
    const approval = await askOwner(
      deps,
      id,
      {
        text,
        jobId: row.job_id,
        fromLabel: row.from_label,
        requesterId: row.requester_id,
      },
      actor
    );
    await deps.tx.append(
      'request.escalated',
      { kind: 'request', id },
      { requestId: id, ref: approval.ref }
    );
    return approval;
  });

  if (!opened) {
    throw conflict(MISSED);
  }

  return opened;
};

/** Resolve known requests before their posted event reaches listeners.
 * @param {RequestDeps} deps - Services
 * @param {string} id - Thread
 * @param {Post} data - Validated input
 * @param {{answer:Awaited<ReturnType<typeof prepare>>,waitingOn:'agent'|'human'}} route - Queue and rule match
 */
export const dispatch = async (deps, id, data, { answer, waitingOn }) => {
  if (data.kind === 'approval') {
    await askOwner(deps, id, data);
  } else if (data.kind === 'blocker' && waitingOn === 'human') {
    await alertBlocker(deps, id);
  } else if (answer) {
    await answerThread(deps, id, data.jobId, answer);
  }
};

/** Save a daemon answer and its audit entry in the enclosing transaction.
 * @param {RequestDeps} deps - Services
 * @param {string} id - Thread
 * @param {string|null|undefined} jobId - Verified job
 * @param {{text:string,rule:string}} answer - Rule match
 */
const answerThread = async (deps, id, jobId, answer) => {
  await reply(deps, id, answer.text, {
    by: 'auto-answered by Vespiary',
    close: true,
    resolution: 'auto',
  });
  await deps.audit.record({
    actor: 'Vespiary',
    via: 'daemon',
    action: 'request.auto_answer',
    target: id,
    data: { rule: answer.rule, jobId },
  });
};

/** Recheck existing questions before the orchestrator resumes after an upgrade.
 * @param {RequestDeps} deps - Services
 */
export const answerBacklog = async deps => {
  const { store, tx } = deps;
  const rows = await store.all(
    `SELECT r.id, r.job_id FROM requests r JOIN api_tokens t ON t.id = r.requester_id
      JOIN jobs j ON j.id = r.job_id
      WHERE r.waiting_on = 'agent' AND r.kind = 'question'
        AND r.account_ref = 'token:' || t.id AND t.role = 'agent'
        AND t.scope = 'job:' || r.job_id
        AND j.state IN ('queued','leased','running') ORDER BY r.id`
  );
  for (const { id, job_id: jobId } of rows) {
    await tx.run(async () => {
      const job = await lockJob(deps, jobId);
      if (FINISHED_STATES.includes(job.state)) {
        return;
      }
      const row = await store.get(
        `SELECT text FROM requests WHERE id = ? AND waiting_on = 'agent' AND kind = 'question'${forUpdate(store)}`,
        [id]
      );
      if (!row) {
        return;
      }
      const answer = await autoAnswer(deps, toJob(job), row.text);
      if (answer) {
        await answerThread(deps, id, jobId, answer);
      }
    });
  }
};
