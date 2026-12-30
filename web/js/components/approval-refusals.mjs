import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Decision } from './approval-card.mjs' */

/**
 * @typedef {{ approve?: string | null, deny?: string | null, dismiss?: string | null }} Refusals
 * Why the viewer may not give each answer, or close without one
 */

const OWNERS_ONLY = 'Only an owner can decide';

/**
 * What only an owner decides, as the server's `isForOwners`.
 *
 * @param {any} approval - An approval
 * @returns {boolean} Whether it is one of those
 */
const forOwners = ({ kind, detail }) =>
  ['mcp-server', 'unsigned-skill', 'gate.owner', 'issue.write'].includes(
    kind
  ) ||
  (['mcp.confirm', 'queue.clear'].includes(kind) && detail?.owner === true);

/**
 * Why each answer is refused. The server says what this viewer `may` do; a
 * reason handed in only words a refusal then. What nobody may approve has a
 * reason of its own.
 *
 * @param {any} approval - A pending approval
 * @param {string | null} [denied] - Why the viewer may not decide
 * @returns {Refusals} The reasons
 */
export const refusals = (approval, denied) => {
  const { may } = approval;
  if (forOwners(approval) && !isAdmin()) {
    const reason = OWNERS_ONLY;
    return { approve: reason, deny: reason, dismiss: may ? null : reason };
  }
  if (!may) {
    return { approve: denied, deny: denied, dismiss: denied };
  }
  const reason = denied ?? 'Your roles don’t let you decide this.';
  return {
    approve: may.approve ? null : (approval.approveDenied ?? reason),
    deny: may.deny ? null : reason,
  };
};

/**
 * @param {Decision} decision - Command
 * @param {Refusals} refused - The reasons
 * @returns {string | null | undefined} Why its button is off. Where the server
 * says who may dismiss, that button shows only to them
 */
export const reasonFor = (decision, { approve, deny, dismiss }) => {
  if (decision === 'dismiss') {
    return dismiss;
  }

  return decision === 'deny' ? deny : approve;
};

/**
 * A button says why on its own when the other one still works.
 *
 * @param {Refusals} refused - The reasons
 * @returns {Markup | null} A badge when neither answer is the viewer's
 */
export const Lock = ({ approve, deny }) => {
  if (!approve || !deny) {
    return null;
  }

  return html`<${Badge} icon="lock" title=${approve}
    >${approve === OWNERS_ONLY ? approve : 'Permission required'}<//
  >`;
};
