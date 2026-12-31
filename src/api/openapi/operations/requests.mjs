import {
  bulkBody,
  bulkDecisionBody,
  decisionBody,
} from '#api/routes/approval-batch.mjs';
import {
  createBody as approvalBody,
  standingRuleBody,
  listQuery as approvalsQuery,
  refParams,
  waitQuery,
} from '#api/routes/approvals.mjs';
import {
  listQuery,
  postBody,
  replyBody,
  cleanupBody,
} from '#api/routes/requests.mjs';
import { idParams } from '#api/validation.mjs';
import { decisionAnswer } from '#services/decision-input.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, ORCHESTRATOR, ORCHESTRATOR_OR_AGENT, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const ACCEPTS =
  ' Accepting review findings with `reviewChoice: land` takes `manage` in the project like any other answer, and a dashboard session with a passkey confirmation newer than the request and its reference in `confirm`. API tokens and the CLI on the server may not. This queues the reviewed commit for checks.';

/**
 * Approving, denying and cancelling share their shape.
 *
 * @param {'approve' | 'deny' | 'cancel'} action - The decision
 * @param {string} summary - What it does
 * @returns {Operation} The operation
 */
const decision = (action, summary) => ({
  method: 'POST',
  path: `${V1}/approvals/:ref/${action}`,
  id: `${action}Approval`,
  tag: 'Approvals',
  summary,
  roles: ADMIN,
  ...(action === 'cancel' ? {} : { action: 'approve' }),
  params: refParams,
  body: action === 'cancel' ? 'none' : decisionBody,
  description:
    action === 'cancel'
      ? 'Takes `manage` in the project of the approval, or in every project for one of none.'
      : `Who may decide depends on what is asked and in which project. A confirmation of a destructive tool call takes \`manage\` there, a stuck review too, a landing \`land\`, anything else of a project \`approve\`. Only an owner in a passkey session can decide their own dashboard request for a system or Node.js upgrade, repeating the approval reference in \`confirm\`. Bearer tokens and the CLI socket cannot decide their own requests.${action === 'approve' ? ACCEPTS : ''}`,
});

/** @type {Operation[]} */
export const REQUEST_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/requests/close-obsolete`,
    id: 'closeObsoleteRequests',
    tag: 'Requests',
    summary: 'Close open requests from finished jobs',
    roles: ORCHESTRATOR,
    person: 'may `manage` in every project',
    body: cleanupBody,
  },
  {
    method: 'GET',
    path: `${V1}/requests`,
    id: 'listRequests',
    tag: 'Requests',
    summary: 'List requests',
    description:
      'Filter by status or queue group. Waiting groups are oldest first. Use `offset` or `before` with `limit`. `total` counts the filtered matches and `groups` counts each visible queue before paging.',
    roles: READ,
    projects: 'scoped',
    query: listQuery,
  },
  {
    method: 'GET',
    path: `${V1}/requests/:id`,
    id: 'getRequest',
    tag: 'Requests',
    summary: 'Read a request and its replies',
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/requests`,
    id: 'postRequest',
    tag: 'Requests',
    summary: 'Ask the orchestrator',
    description:
      "At most 100 open requests per caller. An agent's request is filed under its token with a priority capped at 0, raised to 1 for a blocker. Only admins, orchestrators and agents can file blockers or approvals. Approval options are the yes and no labels, in order. A dashboard session that is not an owner's also gets a priority of at most 0, and its `sessionId` is dropped.",
    roles: ORCHESTRATOR_OR_AGENT,
    action: 'request',
    body: postBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/requests/:id/reply`,
    id: 'replyToRequest',
    tag: 'Requests',
    summary: 'Answer a request',
    description:
      "With `close: true`, closes it too. Reopen a closed request before replying. An active claim held by another orchestrator returns 409 to orchestrator callers. A person's reply on the request they wrote in chat or on the dashboard does not answer it: it goes to the orchestrator as their next message and its `deliveredAt` is `0`. An agent answering before the orchestrator was told of that reply gets 409 once.",
    roles: ORCHESTRATOR,
    person:
      'may `manage` in every project, for a request that does not wait for an owner',
    errors: [409],
    params: idParams,
    body: replyBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/requests/:id/close`,
    id: 'closeRequest',
    tag: 'Requests',
    summary: 'Close a request',
    description:
      'Its replies stay readable. An active claim held by another orchestrator returns 409 to orchestrator callers.',
    roles: ORCHESTRATOR,
    person:
      'may `manage` in every project, for a request that does not wait for an owner',
    errors: [409],
    params: idParams,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/requests/:id/reopen`,
    id: 'reopenRequest',
    tag: 'Requests',
    summary: 'Reopen a closed request',
    description:
      'The orchestrator picks it up again. An active claim held by another orchestrator returns 409 to orchestrator callers.',
    roles: ORCHESTRATOR,
    person: 'may `manage` in every project',
    errors: [409],
    params: idParams,
    body: 'none',
  },
  {
    method: 'GET',
    path: `${V1}/approvals`,
    id: 'listApprovals',
    tag: 'Approvals',
    summary: 'List approvals',
    description:
      'By state (`decided` for every state but pending) and by text in the ref, kind, summary or either person, or with `kinds` (comma-separated) in those kinds too, newest first. For the next page, pass the id of the last approval as `before`. Filter by `jobId` for one job. Personal approvals include `requesterPersonId` and `deciderPersonId` when recorded. `serverFiled` says that Vespiary filed it itself, and an answered one carries `answered`: `how` the answer was given and, when a person gave it, `person`. `landingDenied` says why the caller cannot approve the landing that a pending decision asks for. `changesProtected` names, as `path`, a file of that work which decides how work is checked; a null `path` means that could not be checked. `approveDenied` why nobody can approve a file edit that does not show its change. For earliest deadlines first, start with `fromExpiry=0`, then send the last expiresAt as `fromExpiry` and id as `before` together. `view=summary` leaves the long parts of `detail`, such as a review report, out and names them in `omitted`; `GET /approvals/{ref}` has them. An unchanged `If-None-Match` is a 304.',
    roles: READ,
    projects: 'scoped',
    query: approvalsQuery,
  },
  {
    method: 'GET',
    path: `${V1}/approvals/:ref`,
    id: 'getApproval',
    tag: 'Approvals',
    summary: 'Read an approval',
    roles: READ,
    projects: 'scoped',
    params: refParams,
  },
  {
    method: 'POST',
    path: `${V1}/approvals`,
    id: 'requestApproval',
    tag: 'Approvals',
    summary: 'Ask for an approval',
    description:
      "Waits up to `wait` seconds (at most 3600) for the decision, and answers with the approval as it stands then. An agent's approval is bound to its job. System kinds, including `queue.clear` and `orchestrator.decision`, are refused.",
    roles: ORCHESTRATOR_OR_AGENT,
    query: waitQuery,
    body: approvalBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/approvals/bulk-approve`,
    id: 'bulkApprove',
    tag: 'Approvals',
    summary: 'Approve selected pending approvals with their default options',
    description:
      'Requires a fresh owner passkey session or the local admin socket. Returns approved references and skipped items with reasons.',
    roles: ADMIN,
    ownerOnly: true,
    body: bulkBody,
  },
  {
    method: 'POST',
    path: `${V1}/approvals/bulk-decide`,
    id: 'bulkDecide',
    tag: 'Approvals',
    summary: 'Reject, withdraw, dismiss or decide selected approvals',
    description:
      'Returns decided references and skipped IDs with reasons. Choosing an option takes what that option needs, withdrawing takes `manage` as for one approval. The land action selects only verified landing options, takes `steer` and `land` in their project, and one passkey confirmation of the last ten minutes covers the batch, or a person’s own token as for one. The review action is for stuck reviews only. With `reviewChoice: land` it takes `manage` in each project and a dashboard session with a passkey confirmation newer than the selected requests, and queues the accepted commits for checks.',
    roles: ADMIN,
    action: 'approve',
    person: 'may `steer` in the project',
    body: bulkDecisionBody,
  },
  {
    method: 'GET',
    path: `${V1}/standing-approvals`,
    id: 'listStandingApprovals',
    tag: 'Approvals',
    summary: 'List standing approvals',
    roles: ADMIN,
    ownerOnly: true,
  },
  {
    method: 'POST',
    path: `${V1}/standing-approvals`,
    id: 'createStandingApproval',
    tag: 'Approvals',
    summary: 'Authorize a standing approval as an owner',
    roles: ADMIN,
    ownerOnly: true,
    body: standingRuleBody,
  },
  {
    method: 'POST',
    path: `${V1}/standing-approvals/:ref`,
    id: 'editStandingApproval',
    tag: 'Approvals',
    summary: 'Replace a standing approval as an owner',
    roles: ADMIN,
    ownerOnly: true,
    params: refParams,
    body: standingRuleBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/standing-approvals/:ref`,
    id: 'revokeStandingApproval',
    tag: 'Approvals',
    summary: 'Revoke a standing approval',
    roles: ADMIN,
    ownerOnly: true,
    params: refParams,
  },
  decision('approve', 'Approve'),
  decision('deny', 'Deny'),
  decision('cancel', 'Cancel a pending approval'),
  {
    method: 'POST',
    path: `${V1}/approvals/:ref/dismiss`,
    id: 'dismissApproval',
    tag: 'Approvals',
    summary: 'Close a pending approval without answering it',
    description:
      "For whoever may answer it: `steer` for a decision, and what denying takes for any other approval. A person's token cannot dismiss what that person asked for. It ends as cancelled with `dismissed`, which approves nothing: whatever waits on it takes it as no.",
    roles: ADMIN,
    action: 'approve',
    person: 'may `steer` in the project',
    params: refParams,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/approvals/:ref/choose`,
    id: 'chooseDecisionOption',
    tag: 'Approvals',
    summary: 'Answer a decision by choosing an option',
    description:
      'Answers an approval of kind `orchestrator.decision`. The option says who may choose it: `steer` in the project of the decision and of the job it acts on, `manage` everywhere without a project, `land` for landing, an owner for what changes Vespiary itself. A landing choice requires a fresh passkey session, or a person’s own token with `approve` and `steer` in its list for work that person did not ask for; one that adds checks an owner’s session. A choice that asks for clarification, or `Answer in note`, needs a note that is not blank. The response includes the recorded option and any note.',
    roles: ADMIN,
    projects: 'scoped',
    params: refParams,
    body: decisionAnswer,
  },
];
