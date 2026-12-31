import { conflict, invalid, notFound } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';
import { forUpdate } from '#store/sql.mjs';

import { create } from './approval-create.mjs';
import { DECISION_KIND } from './constants.mjs';
import {
  decisionInput,
  isReviewAction,
  proposalDecision,
} from './decision-input.mjs';
import { workRoot } from './decisions.mjs';
import { MISSED, missedFollowUp } from './request-follow-up.mjs';

/** @import { z } from 'zod' */
/** @import { ApprovalsDeps, Approval } from './types.d.ts' */
/** @import { DecisionInput, DecisionOrigin } from './decision-types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/** @param {DecisionInput['options'][number]['action']} action - Proposed action
 * @returns {string | null} Job or work item the action applies to. */
const actionTarget = action => {
  if (action && 'workItem' in action) {
    return action.workItem;
  }
  return action && 'job' in action ? action.job : null;
};

/** @param {ApprovalsDeps} deps - Request store
 * @param {string|undefined} ref - Optional request or job reference
 * @returns {Promise<Row | null>} The locked
 * request, or null without a request reference. */
const linkedRequest = async (deps, ref) => {
  if (!ref?.startsWith('r_')) {
    return null;
  }
  const request = await deps.store.get(
    `SELECT id, job_id, status, waiting_on, wake_at, approval_ref, requester_id, from_label FROM requests WHERE id = ?${forUpdate(deps.store)}`,
    [ref]
  );
  if (!request) {
    throw notFound(`request ${ref} not found`);
  }
  if (request.status !== 'open' || request.approval_ref) {
    throw invalid('The request must be open and have no approval');
  }
  if (!request.requester_id) {
    throw invalid(
      'Original requester unknown. Ask them to post a new request.'
    );
  }
  return request;
};

/** @param {DecisionInput['options'][number]['action']} action - Proposed action
 * @param {string} [work] - Linked work or request */
const assertClarificationTarget = (action, work) => {
  if (action?.type === 'request_clarification' && !work?.startsWith('r_')) {
    throw invalid('Clarification requires a linked request');
  }
};

/** Validate references between choices and keep expiry safe.
 * @param {DecisionInput} data - Validated input
 * @param {DecisionOrigin} origin - Trusted filing context
 */
const validateChoices = (data, origin) => {
  const options = new Map(data.options.map(option => [option.label, option]));
  if (options.size !== data.options.length) {
    throw invalid('Decision option labels must be unique');
  }
  if (data.recommendation && !options.has(data.recommendation)) {
    throw invalid('Recommendation must name an option');
  }
  if (
    data.default &&
    (!options.has(data.default) || options.get(data.default)?.action)
  ) {
    throw invalid('Default must name an option without an action');
  }
  for (const { action } of data.options) {
    if (action?.type === 'land' && !origin.landing) {
      throw invalid(
        'The merge queue files landing decisions for tested candidates'
      );
    }
    assertClarificationTarget(action, data.work_ref);
    const job = actionTarget(action);
    if (job && job !== data.work_ref) {
      throw invalid('The job in an option action must match work_ref');
    }
  }
};

/** @param {string} context - What the decision is about
 * @returns {string} Context cut to what a request may store. */
const escalationReason = context =>
  cutText(context, 2000, { where: 'the approval has the whole text' });

/** Files a validated decision, inside the caller's transaction.
 * @param {ApprovalsDeps} deps - Approval store
 * @param {{ title: string, expiresIn: number | undefined, detail: Omit<z.output<typeof proposalDecision>, 'title' | 'expires_in'> }} data - The decision
 * @param {DecisionOrigin} origin - Trusted filing context
 * @returns {Promise<Approval | null>} Recorded decision, or null when its
 * request holds words the orchestrator has not heard
 */
const fileDecision = async (deps, { title, expiresIn, detail }, origin) => {
  const work = detail.work_ref;
  const request = await linkedRequest(deps, work);
  const untold = await missedFollowUp(deps, request, { agentOnly: true });
  if (untold) {
    return null;
  }
  const jobId = request ? request.job_id : work;
  const reviewAction = detail.options.find(option =>
    isReviewAction(option.action)
  )?.action;
  let reviewSeriesId;
  if (isReviewAction(reviewAction)) {
    reviewSeriesId = await workRoot(deps, reviewAction.workItem);
  }
  const approval = await create(
    deps,
    {
      kind: DECISION_KIND,
      summary: title,
      detail: {
        ...detail,
        detected: origin.detected ?? false,
        landing: origin.landing,
      },
      requestedBy: request?.from_label ?? origin.by,
      requesterId: request?.requester_id ?? origin.principal,
      timeoutSec: expiresIn,
      jobId,
    },
    {
      system: true,
      repeatable: true,
      decisionKey: origin.key,
      reviewSeriesId,
      escalatedBy: request ? (origin.principal ?? origin.by) : undefined,
      decisionRecipient: origin.by,
    }
  );
  if (request && work && approval.state === 'pending') {
    await deps.store.run(
      "UPDATE requests SET kind = 'approval', waiting_on = 'human', approval_ref = ?, escalation_reason = ?, updated_at = ? WHERE id = ?",
      [approval.ref, escalationReason(detail.context), deps.clock.now(), work]
    );
    await deps.tx.append(
      'request.escalated',
      { kind: 'request', id: work },
      { requestId: work, ref: approval.ref }
    );
  }
  return approval;
};

/** @param {ApprovalsDeps} deps - Approval store
 * @param {z.input<typeof proposalDecision>} input - Decision, without trusted metadata
 * @param {DecisionOrigin} origin - Trusted filing context
 * @returns {Promise<Approval>} Recorded decision
 */
export const createDecision = async (deps, input, origin) => {
  const { title, expires_in, ...detail } = parseInput(
    origin.proposal ? proposalDecision : decisionInput,
    scrubRecord(input),
    'decision'
  );
  validateChoices({ title, expires_in, ...detail }, origin);
  const filed = await deps.tx.run(() =>
    fileDecision(deps, { title, expiresIn: expires_in, detail }, origin)
  );
  if (!filed) {
    throw conflict(MISSED);
  }

  return filed;
};
