import { hash } from 'node:crypto';

import { isGranted } from '#access/groups.mjs';
import { can } from '#access/index.mjs';
import { askerOf } from '#access/principal.mjs';
import { isPerson, principalOf } from '#api/auth/rights.mjs';
import { actorName } from '#core/actors.mjs';
import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { ISSUE_WRITE_KIND, MCP_CONFIRM_KIND } from '#services/constants.mjs';

import { audit } from './audit.mjs';
import { approvalFor, assertStillAllowed, onceApproved } from './gate.mjs';
import { approvalWait, confirmationRef } from './input-schemas.mjs';
import { result } from './result.mjs';

/** @import { ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js' */
/** @import { Removal } from '#git/queue/removal.mjs' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/**
 * @typedef {object} Confirmable
 * @property {Removal} [removal] - Entry removed by the decision itself
 * @property {boolean} [ownerOnly] - Require an owner decision, asked in the
 * dashboard or chat only
 * @property {boolean} [owner] - What it changes is for owners, so only they
 * decide an approval of it
 * @property {string | null} [projectId] - The one project it acts on, whose
 * owners and admins decide an approval of it; without one, those of every
 * project
 * @property {string} tool - The tool, to call again with `approval_ref`
 * @property {string | null} target - What it acts on, for the audit log
 * @property {string} summary - What will happen, in Vespiary's words
 * @property {Record<string, unknown>} args - The call's arguments that
 * define the action (an approval covers exactly these)
 * @property {string} [ref] - The approval the caller presents
 * @property {number} waitSec - How long to wait for a decision
 * @property {{expected: string, count: number}} [snapshot] - Jobs shown at confirmation
 * @property {boolean} [whole] - Whether the summary names all that a yes does,
 * so that chat may approve it
 * @property {(expected?: string) => Promise<ToolResult>} act - The action
 */

/** The input fields of a tool that may wait for a human's approval. */
export const confirmInput = {
  approval_ref: confirmationRef.describe(
    'the approval a first call returned, once a human approved it (only when your client cannot ask you to confirm)'
  ),
  wait_sec: approvalWait.describe(
    "how long to wait for a human's decision on an approval"
  ),
};

/**
 * The form an elicitation shows: one box to tick.
 *
 * @type {ElicitRequestFormParams['requestedSchema']}
 */
const CONFIRM_SCHEMA = {
  type: 'object',
  properties: {
    confirm: {
      type: 'boolean',
      title: 'Confirm',
      description: 'Tick to go ahead',
      default: false,
    },
  },
  required: ['confirm'],
};

/**
 * Whether a caller's destructive calls need confirming: people's own clients
 * (including personal tokens). Vespiary's agents keep their own flows.
 *
 * @param {Pick<Auth, 'role'>} auth - The caller
 * @returns {boolean} True for people’s clients
 */
export const confirmsDestructive = auth =>
  auth.role === 'operator' || auth.role === 'admin' || auth.role === 'observer';

/**
 * Whether the client's own yes counts. A person's client confirms only what
 * that person could decide as the approval the call would file instead.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {{ projectId?: string | null, owner?: boolean }} action - What it
 * acts on, and whether it takes an owner
 * @returns {Promise<boolean>} True when it does
 */
export const confirmsOwn = async ({ auth, services }, { projectId, owner }) => {
  if (!isPerson(auth)) {
    return true;
  }
  const person = principalOf(auth);

  if (owner) {
    return can(person, 'instance.owner');
  }
  let project = null;

  if (projectId) {
    project = await services.projects.get(projectId);
  }

  return isGranted(person, 'manage', project);
};

/**
 * Sorts an object's keys at every level, so equal arguments hash equally.
 *
 * @param {unknown} value - Any JSON value
 * @returns {unknown} The value with sorted keys
 */
const sorted = value => {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map(key => [key, sorted(/** @type {any} */ (value)[key])])
    );
  }

  return value;
};

/**
 * A short digest of a call: an approval covers that call only.
 *
 * @param {string} tool - The tool
 * @param {Record<string, unknown>} args - The arguments that define it
 * @returns {string} The digest, hex
 */
const callDigest = (tool, args) =>
  hash('sha256', JSON.stringify([tool, sorted(args)]), 'hex').slice(0, 32);

/**
 * Asks the person at the client, through a form elicitation, whether to go
 * ahead. No answer in time, or a client error, counts as no.
 *
 * @param {ToolCall} call - The caller, with its elicitation
 * @param {string} message - What will happen
 * @returns {Promise<boolean>} True only when they ticked the box and accepted
 */
const askPerson = async (call, message) => {
  const elicit = /** @type {NonNullable<ToolCall['elicit']>} */ (call.elicit);

  try {
    const answer = await elicit({
      mode: 'form',
      message,
      requestedSchema: CONFIRM_SCHEMA,
    });

    return answer.action === 'accept' && answer.content?.confirm === true;
  } catch (error) {
    call.log.warn({ err: error }, 'MCP confirmation failed');

    return false;
  }
};

/**
 * Asks the person at the client to confirm and audits the answer.
 *
 * @param {ToolCall} call - The caller, with its elicitation
 * @param {{ tool: string, target: string | null, summary: string }} action
 * - The tool, what it acts on and what will happen
 * @returns {Promise<boolean>} Whether they confirmed
 */
export const elicitConfirmation = async (call, { tool, target, summary }) => {
  const confirmed = await askPerson(call, `Vespiary: ${summary}`);

  await audit(
    call,
    confirmed ? 'mcp.confirm.accepted' : 'mcp.confirm.declined',
    target,
    { tool, summary }
  );

  if (confirmed) {
    await assertStillAllowed(call);
  }
  return confirmed;
};

/**
 * How an approval names the caller, for the people deciding it.
 *
 * @param {ToolCall} call - The caller
 * @returns {string} The actor, its role and the client it uses
 */
const askedBy = call => {
  const client = call.client
    ? `, from a client calling itself "${call.client.name}"`
    : '';

  return `asked over MCP by ${actorName(call.auth.actor)} (${call.auth.role}${client})`;
};

/**
 * Rejects approvals issued before job sets were pinned.
 *
 * @param {unknown} expected - Stored job digest
 * @returns {string} The digest to verify inside the write transaction
 */
export const approvedJobs = expected => {
  if (typeof expected !== 'string') {
    throw conflict('missing approved job set, confirm again');
  }

  return expected;
};

/**
 * Runs a destructive action once confirmed: by the person at the client
 * when it can ask (MCP elicitation), else by a human approving the approval
 * this files, after which the client calls again with `approval_ref`. One
 * approval covers exactly this call, once.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {Confirmable} action - The action and how to confirm it
 * @returns {Promise<ToolResult>} The action's result, or where it stands
 */
export const confirmThen = async (call, action) => {
  if (!action.ownerOnly && !action.ref && call.elicit) {
    const own = await confirmsOwn(call, action);

    if (own) {
      const confirmed = await elicitConfirmation(call, action);

      if (!confirmed) {
        return result(`Not done: "${action.summary}" was not confirmed.`, {
          status: 'declined',
        });
      }

      return action.act(action.snapshot?.expected);
    }
  }

  // What became a change for owners since it was asked needs one of theirs.
  const match = {
    tool: action.tool,
    // Older daemons must not spend an automatic removal a second time.
    call: callDigest(
      action.removal ? 'merge.remove' : action.tool,
      action.args
    ),
    ...(action.owner && { owner: true }),
  };
  const approval = await approvalFor(call, {
    kind: action.ownerOnly ? ISSUE_WRITE_KIND : MCP_CONFIRM_KIND,
    summary: `${action.summary}; ${askedBy(call)}`,
    projectId: action.projectId,
    detail: {
      ...match,
      target: action.target,
      ...(action.removal && { removal: action.removal }),
      ...(action.snapshot && { ...action.snapshot, filter: action.args }),
      // Masking cuts the stored summary, so it would no longer say all.
      ...(action.whole &&
        scrubText(action.summary, Infinity) === action.summary && {
          whole: true,
        }),
    },
    match,
    decisionKey: action.removal
      ? callDigest('merge.remove', {
          principal: askerOf(call.auth),
          scope: call.auth.scope,
          ...match,
          removal: action.removal,
        })
      : undefined,
    ref: action.ref,
    waitSec: action.waitSec,
  });

  return completeConfirmation(call, action, approval);
};

/** An automatic removal is already applied in the deciding transaction.
 * @param {ToolCall} call - Authenticated client
 * @param {Confirmable} action - Requested operation
 * @param {Approval} approval - Its current confirmation
 * @returns {Promise<ToolResult>} Receipt or action result */
async function completeConfirmation(call, action, approval) {
  if (approval.detail.removal && action.tool === 'merge_queue_add') {
    const { state: status, ref, expiresAt } = approval;
    if (status === 'pending') {
      return result(
        `Approval ${ref} is pending. Approval removes this entry automatically. No second call is needed.`,
        { status, ref, expiresAt }
      );
    }
    if (status === 'approved' && !approval.detail.removalApplied) {
      throw conflict(
        'An older node recorded this approval without removing the entry. Request removal again.'
      );
    }
    if (status === 'approved') {
      return result('Merge queue updated', { status, ref });
    }
  }
  return onceApproved(call, approval, {
    tool: action.tool,
    /**
     * Uses the original snapshot even on a later call.
     * @returns {Promise<ToolResult>} The result for the previously captured confirmation.
     */
    act: () =>
      action.act(
        action.snapshot ? approvedJobs(approval.detail.expected) : undefined
      ),
  });
}

/**
 * Runs an action at once for Vespiary's agents, and after confirmation for
 * people's own clients.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {Confirmable} action - The action and how to confirm it
 * @returns {Promise<ToolResult>} The action's result, or where it stands
 */
export const confirmIfPerson = (call, action) =>
  confirmsDestructive(call.auth) ? confirmThen(call, action) : action.act();
