import { can } from '#access/index.mjs';
import { actorName } from '#core/actors.mjs';
import { forbidden } from '#core/errors.mjs';

import {
  isForOwners,
  mayDecide,
  REVIEW_KINDS,
  scopeOf,
} from './approval-decision.mjs';
import { personPrincipal, tokenPrincipal } from './audit.mjs';
import { isDecision } from './decision-input.mjs';
import { assertLandDecision } from './land-decision.mjs';
import { personById } from './people-read.mjs';
import { actingAs } from './person-tokens.mjs';
import { lookup as liveToken } from './tokens.mjs';

/**
 * @import {
 *   Approval,
 *   ApprovalDecision,
 *   Person,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

/** @import { ApprovalScope } from './approval-decision.mjs' */

/**
 * Refuses a decider who may not give this answer (`mayDecide`).
 *
 * @param {Approval} approval - The approval
 * @param {ApprovalDecision} decision - Who decides, with roles, groups and
 * permissions
 * @param {ApprovalScope} scope - Its projects
 * @returns {void}
 */
export const refuseDecider = (approval, decision, scope) => {
  const { project } = scope;

  assertLandDecision(approval, decision, project);
  if (isForOwners(approval) && !can(decision, 'instance.owner')) {
    throw forbidden('Only owners can decide this approval');
  }

  if (!mayDecide(decision, approval, scope, decision)) {
    if (REVIEW_KINDS.has(approval.kind)) {
      throw forbidden(
        'Only owners and admins of the project can decide this approval'
      );
    }

    const where = project ? `for ${project.name}` : 'outside their projects';

    throw forbidden(
      `${actorName(decision.by)} may not ${isDecision(approval) ? 'choose this option' : 'decide approvals'} ${where}`
    );
  }
};

/**
 * `refuseDecider` with the approval's projects as they are stored now.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @param {ApprovalDecision} decision - Who decides, with roles, groups and
 * permissions
 * @returns {Promise<void>}
 */
export const assertMayDecide = async (deps, approval, decision) => {
  const scope = await scopeOf(deps, approval);

  refuseDecider(approval, decision, scope);
};

/**
 * The person who answers, or whose token does, with what is left of their
 * rights at this moment.
 *
 * @param {ServiceDeps} deps - The store and clock, inside the transaction
 * @param {ApprovalDecision} decision - Who decides
 * @returns {Promise<Person | undefined>} The person; none for whoever is no
 * person, such as the CLI or a token with a role
 */
const deciderNow = async (deps, { by, principal, lent, reviewChoice }) => {
  const tokenId = tokenPrincipal(principal);

  if (tokenId) {
    const token = await liveToken(deps, tokenId);

    if (!token) {
      throw forbidden(`${by} has ended`);
    }

    // Accepting a review's open findings lands them.
    if (
      reviewChoice === 'land' &&
      token.access &&
      !token.permissions?.includes('owner') &&
      !token.access.includes('landings:write')
    ) {
      throw forbidden(
        `${by} may not accept the open findings: its Landings switch is off`
      );
    }

    return token.person && actingAs(token.person, token, lent);
  }

  const id = personPrincipal(principal);

  if (!id) {
    return undefined;
  }

  const person = await personById(deps, id);

  if (!person) {
    throw forbidden(`${by} is no longer in People`);
  }

  return person;
};

/**
 * A decision with the rights its person has at this moment. What the caller
 * passed was read before the transaction, for a session, a token or a chat
 * message, and may be older than a change of their groups.
 *
 * @param {ServiceDeps} deps - The store and clock, inside the transaction
 * @param {ApprovalDecision} given - Who decides
 * @returns {Promise<ApprovalDecision & Partial<Pick<Person, 'groups'>>>} The
 * decision; with the rights it was given for whoever is no person
 */
export const withCurrentRights = async (deps, given) => {
  const person = await deciderNow(deps, given);
  const tokenId = tokenPrincipal(given.principal) ?? undefined;
  const decision = { ...given, personId: person?.id, tokenId };

  if (!person) {
    return decision;
  }

  const { roles, permissions, groups } = person;

  return { ...decision, roles, permissions, groups };
};
