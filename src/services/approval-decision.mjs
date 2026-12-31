import { answerRule } from '#access/answers.mjs';
import { isGranted } from '#access/groups.mjs';
import { can, projectResource } from '#access/index.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { sqlList } from '#store/sql.mjs';

import { projectsOf } from './approval-query.mjs';
import { SYSTEM_UPDATE_KIND } from './constants.mjs';
import { isDecision, mayChoose } from './decision-input.mjs';
import { decisionDetail } from './decisions.mjs';
import { peopleBehindEach } from './token-askers.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Approval, ApprovalDecision, ServiceDeps } from './types.d.ts' */
/**
 * @typedef {object} ApprovalScope
 * @property {{ id: string, name: string } | null} project - The approval's
 * @property {Map<string, { id: string, name: string } | null>} targets - Those
 * of the jobs a decision's options name, by option: null for a job that is
 * gone, no entry for an option that names none
 */

/** What a review files when it is stuck, or out of rounds. */
export const REVIEW_KINDS = new Set(['approval', 'review-cap']);

/**
 * Refuses whoever may answer nothing at all. Ask before the approval is read,
 * so that this tells nobody what exists.
 *
 * @param {ApprovalDecision} decision - Who decides, with the rights of now
 * @param {string} verb - What they want to do
 * @returns {void}
 */
export const assertAnswersSome = (decision, verb) => {
  const some =
    can(decision, 'instance.owner') ||
    isGranted(decision, 'approve') ||
    isGranted(decision, 'steer') ||
    isGranted(decision, 'manage');

  if (!some) {
    throw forbidden(`only people who may approve can ${verb} approvals`);
  }
};

/**
 * Whether only an owner may decide an approval, whatever its project.
 *
 * @param {Pick<Approval, 'kind' | 'detail' | 'serverFiled'>} approval - The
 * approval
 * @returns {boolean} True when it is
 */
export const isForOwners = approval => answerRule(approval).who === 'owner';

/**
 * The jobs the options of a decision act on.
 *
 * @param {Approval} approval - Any approval
 * @returns {{ label: string, job: string }[]} The options that name one
 */
const namedJobs = approval =>
  isDecision(approval)
    ? decisionDetail(approval).options.flatMap(({ label, action }) => {
        const job =
          action && 'job' in action
            ? action.job
            : action && 'workItem' in action && action.workItem;

        return job ? [{ label, job }] : [];
      })
    : [];

/**
 * The projects approvals are about, as `mayDecide` takes them.
 *
 * @param {ServiceDeps} deps - The store
 * @param {readonly Approval[]} approvals - The approvals
 * @returns {Promise<Map<string, ApprovalScope>>} By approval id: its own, and
 * those of the jobs its options act on
 */
export const scopesOf = async (deps, approvals) => {
  const projects = await projectsOf(deps, approvals);
  const jobs = [...new Set(approvals.flatMap(namedJobs).map(({ job }) => job))];
  /** @type {Row[]} */
  let rows = [];

  if (jobs.length) {
    rows = await deps.store.all(
      `SELECT j.id AS job, p.id, p.name FROM jobs j
       JOIN projects p ON p.id = j.project_id WHERE j.id IN ${sqlList(jobs)}`,
      jobs
    );
  }

  const places = new Map(rows.map(({ job, id, name }) => [job, { id, name }]));

  return new Map(
    approvals.map(approval => [
      approval.id,
      {
        project: projects.get(approval.id) ?? null,
        targets: new Map(
          namedJobs(approval).map(({ label, job }) => [
            label,
            places.get(job) ?? null,
          ])
        ),
      },
    ])
  );
};

/**
 * The projects of one approval (`scopesOf`).
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @returns {Promise<ApprovalScope>} Its own, and those of the jobs its options
 * act on
 */
export const scopeOf = async (deps, approval) => {
  const scopes = await scopesOf(deps, [approval]);

  return /** @type {ApprovalScope} */ (scopes.get(approval.id));
};

/**
 * Whether somebody may give or refuse an approval. Deciding, the inbox and the
 * notices all ask here. It does not say that a passkey or somebody else is
 * needed.
 *
 * @param {Principal} person - Who
 * @param {Approval} approval - The approval
 * @param {ApprovalScope} scope - Its projects
 * @param {{ approve?: boolean, option?: string }} [answer] - Whether they say
 * yes; for a decision the option they choose, none for any
 * @returns {boolean} Whether they may
 */
export const mayDecide = (
  person,
  approval,
  { project, targets },
  { approve = true, option } = {}
) => {
  if (can(person, 'instance.owner')) {
    return true;
  }

  if (isForOwners(approval)) {
    return false;
  }

  if (isDecision(approval)) {
    const { options, landing } = decisionDetail(approval);
    const chosen = options.filter(item => item.label === option);

    return (chosen.length ? chosen : options).some(item =>
      mayChoose(person, item, {
        project,
        target: targets.get(item.label),
        landing: Boolean(landing),
      })
    );
  }

  return mayDecideRequest(person, approval, project, approve);
};

/**
 * `mayDecide` for what is no decision and not for owners alone.
 *
 * @param {Principal} person - Who
 * @param {Approval} approval - The approval
 * @param {ApprovalScope['project']} project - Its project
 * @param {boolean} approve - Whether they say yes
 * @returns {boolean} Whether they may
 */
const mayDecideRequest = (person, approval, project, approve) => {
  const resource = projectResource(project);
  const { who } = answerRule(approval);

  // A gate question of no project is about the server.
  if (who === 'system' || (approval.kind === 'gate' && !project)) {
    return can(person, 'job.approve', { scope: 'system' });
  }

  switch (who) {
    case 'confirm':
      return (
        isGranted(person, 'manage', project) ||
        (!approve && can(person, 'job.approve', resource))
      );
    case 'manage':
      return isGranted(person, 'manage', project);
    case 'authorize':
      return can(person, 'decision.authorize', resource);
    case 'approve':
      return (
        can(person, 'job.approve', resource) ||
        (!project && isGranted(person, 'manage', null))
      );
    default:
      return false;
  }
};

/**
 * Checks the requester ban and flags the one exception for the audit log.
 *
 * @param {Approval} approval - The pending approval
 * @param {Row} row - Private principal IDs
 * @param {ApprovalDecision} decision - Who is deciding and how
 * @returns {boolean} Whether the requester is deciding
 */
export const checkSelfDecision = (approval, row, decision) => {
  checkReviewDecision(approval, decision);
  const principal = decision.principal ?? decision.by;
  const selfDecision =
    row.escalated_by === principal ||
    (row.requester_id
      ? row.requester_id === principal
      : approval.requestedBy === decision.by);
  const ownUpgrade =
    decision.approve &&
    approval.kind === SYSTEM_UPDATE_KIND &&
    decision.via === 'web' &&
    can(decision, 'instance.owner') &&
    decision.principal &&
    row.requester_id === decision.principal;
  if (selfDecision && ownUpgrade && !decision.passkeyConfirmed) {
    throw forbidden(
      'To approve your own upgrade, use your passkey after requesting it and confirm its reference.'
    );
  }
  if (selfDecision && !ownUpgrade && !answersOwn(approval, decision)) {
    throw forbidden('requesters cannot decide their own approvals');
  }

  return selfDecision;
};

/**
 * Whether a decision is the answer of a person's token, which `refuseOwnProgram`
 * is about.
 *
 * @param {ApprovalDecision} decision - Who answers
 * @returns {boolean} True when it is
 */
export const isProgram = ({ personId, tokenId }) =>
  Boolean(tokenId && personId);

/**
 * Refuses the answer of a person's token to what that person asked for, or
 * another of their programs did: two of them could agree with each other. In
 * person they may answer their programs. Once the token that asked is gone,
 * nobody knows whose it was, so only somebody in person may answer.
 *
 * @param {Row} row - The approval, with who asked
 * @param {ApprovalDecision} decision - Who answers
 * @param {Awaited<ReturnType<typeof peopleBehindEach>>} behind - Whose programs
 * asked
 * @returns {void}
 */
export const refuseOwnProgram = (row, decision, behind) => {
  const { personId } = decision;

  if (!isProgram(decision)) {
    return;
  }

  for (const asker of [row.requester_id, row.escalated_by]) {
    const people = behind.get(asker);

    if (!people) {
      throw forbidden(
        'the token that asked for this is gone: answer in person, on the dashboard or in chat'
      );
    }

    if (asker === personId) {
      throw forbidden(
        'you asked for this yourself, so no program of yours may answer it'
      );
    }

    if (people.includes(/** @type {string} */ (personId))) {
      throw forbidden(
        'another of your programs asked for this: answer in person, on the dashboard or in chat'
      );
    }
  }
};

/**
 * Whose programs asked for approvals, as `refuseOwnProgram` takes it.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {readonly Row[]} rows - The approvals, with who asked
 * @param {ApprovalDecision} decision - Who answers
 * @returns {ReturnType<typeof peopleBehindEach>} The people by who asked,
 * nobody where it does not matter
 */
export const askersOf = async (deps, rows, decision) =>
  peopleBehindEach(
    deps,
    isProgram(decision)
      ? rows.flatMap(row => [row.requester_id, row.escalated_by])
      : []
  );

/**
 * `refuseOwnProgram` with who asked as it is stored now.
 *
 * @param {ServiceDeps} deps - The store, inside the transaction
 * @param {Row} row - The approval, with who asked
 * @param {ApprovalDecision} decision - Who answers
 * @returns {Promise<void>}
 */
export const assertNotOwnProgram = async (deps, row, decision) => {
  const behind = await askersOf(deps, [row], decision);

  refuseOwnProgram(row, decision, behind);
};

/** @param {Approval} approval - Pending action
 * @param {ApprovalDecision} decision - Authenticated choice */
function checkReviewDecision(approval, decision) {
  if (
    decision.reviewChoice &&
    (!decision.approve || approval.kind !== 'approval')
  ) {
    throw invalid('Review choices apply only to review loop approvals');
  }
}

/**
 * Tells whether the response only concerns the responder's own request.
 *
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether the response is about the own request
 */
const answersOwn = (approval, decision) =>
  clarifiesRequest(approval, decision) || settlesOwnLanding(approval, decision);

/**
 * Whoever queued work decides about its landing only if the merge queue found
 * that they may.
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether they settle their own landing
 */
function settlesOwnLanding(approval, decision) {
  if (decision.landingChecked !== true) {
    return false;
  }
  if (approval.kind === 'land') {
    return true;
  }
  if (!isDecision(approval) || !decisionDetail(approval).landing) {
    return false;
  }
  const { action } =
    decisionDetail(approval).options.find(
      option => option.label === decision.option
    ) ?? {};
  return action?.type !== 'land' || decision.passkeyConfirmed === true;
}

/**
 * Tells whether the chosen option asks for clarification with a note.
 *
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether it asks for clarification
 */
function clarifiesRequest(approval, decision) {
  return (
    isDecision(approval) &&
    Boolean(decision.note?.trim()) &&
    decisionDetail(approval).options.some(
      option =>
        option.label === decision.option &&
        option.action?.type === 'request_clarification'
    )
  );
}
