import { VespiaryError } from '#core/errors.mjs';
import { nodeLabel } from '#core/node-name.mjs';
import { SYSTEM_UPDATE_KIND } from '#services/constants.mjs';

import { closeRequest, replaceRequest } from './state.mjs';

/** @import { Approval } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { SystemPackage, UpdateRequest } from './types.d.ts' */

/**
 * The approval's summary: the node and every package with the versions apt
 * had when asked. The helper installs the newest version apt finds when it
 * runs, which can be newer than the one listed, and the summary says so.
 * Vespiary's own words, with nothing a requester chose.
 *
 * @param {{ id: string, name: string }} node - The node
 * @param {SystemPackage[]} packages - The packages
 * @returns {string} The summary
 */
const approvalSummary = (node, packages) =>
  [
    `Upgrade system packages on ${nodeLabel(node)} with apt:`,
    ...packages.map(
      entry => `- ${entry.name} ${entry.installed} → ${entry.candidate}`
    ),
    'apt installs the newest version available when the upgrade runs, which may be newer than listed.',
  ].join('\n');

/**
 * Files the approval every system package upgrade needs.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, packages: SystemPackage[], by: string,requesterId?:string }}
 * input - The node, the packages and who asked
 * @returns {Promise<Approval>} The pending approval
 */
export const fileSystemApproval = (ctx, { node, packages, by, requesterId }) =>
  ctx.services.approvals.create(
    {
      kind: SYSTEM_UPDATE_KIND,
      summary: approvalSummary(node, packages),
      detail: { node: node.id, packages },
      requestedBy: by,
      requesterId,
    },
    { system: true }
  );

/**
 * The summary of a Node.js update's approval: the node, the versions, and
 * what root does. Vespiary's own words, with nothing a requester chose but
 * a version the report offered.
 *
 * @param {{ id: string, name: string }} node - The node
 * @param {{ from: string | null, to: string }} versions - The installed and
 * the new version
 * @returns {string} The summary
 */
const nodeApprovalSummary = (node, { from, to }) =>
  [
    `Update Node.js on ${nodeLabel(node)} from nodejs.org: ${from ?? 'unknown'} → ${to}.`,
    'Root downloads the release, checks its SHASUMS256.txt against the Node.js release keys and the tarball against that, unpacks it beside the installed one and switches the links to it.',
    'The daemon runs the old Node.js until it restarts.',
  ].join('\n');

/**
 * Files the approval every Node.js update needs.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, from: string | null, to: string, by: string,requesterId?:string }}
 * input - The node, the versions and who asked
 * @returns {Promise<Approval>} The pending approval
 */
export const fileNodeApproval = (ctx, { node, from, to, by, requesterId }) =>
  ctx.services.approvals.create(
    {
      kind: SYSTEM_UPDATE_KIND,
      summary: nodeApprovalSummary(node, { from, to }),
      detail: { node: node.id, nodejs: { from, to } },
      requestedBy: by,
      requesterId,
    },
    { system: true }
  );

/**
 * Withdraws the approval of a request that closed before it was decided;
 * one decided meanwhile is left as it is.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest} request - The request
 * @param {string} by - Who closed it
 * @returns {Promise<void>}
 */
export const withdrawApproval = async (ctx, request, by) => {
  if (!request.approval) {
    return;
  }

  try {
    await ctx.services.approvals.cancel(request.approval.id, { by });
  } catch {
    // Decided or expired already: nothing to withdraw.
  }
};

/**
 * The approval a request waits for, or null when it is gone. Any other
 * error, such as the store's, is thrown, so the request waits for the next
 * round rather than closing.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest} request - The request
 * @returns {Promise<Approval | null>} The approval
 */
const approvalOf = async (ctx, request) => {
  if (!request.approval) {
    return null;
  }

  try {
    const approval = await ctx.services.approvals.get(request.approval.id);

    return approval;
  } catch (error) {
    if (error instanceof VespiaryError && error.code === 'E_NOT_FOUND') {
      return null;
    }

    throw error;
  }
};

/**
 * Moves a request waiting for its approval on once it is decided: approved,
 * it is queued and its node drained (unless it already was); denied,
 * expired or withdrawn, it is closed as cancelled by whoever decided. Runs
 * under the node's lock; the request is written only over the state read.
 *
 * @param {ModuleContext} ctx - The module context (the primary's or a
 * member's, which hold the approvals)
 * @param {UpdateRequest} request - The request as stored, in `approval`
 * @returns {Promise<UpdateRequest | null>} The request as it now is, or null
 * once closed
 */
export const settleApproval = async (ctx, request) => {
  const approval = await approvalOf(ctx, request);

  if (approval?.state === 'pending') {
    return request;
  }

  const stands = approval
    ? ctx.services.approvals.answerStands(approval)
    : { ok: false };

  if (!approval || !stands.ok) {
    const refused = approval?.state === 'approved';
    await closeRequest(ctx.services, request, null, {
      actor: (!refused && approval?.decidedBy) || 'vespiary',
      ...(refused && { reason: stands.reason }),
    });

    return null;
  }

  const node = await ctx.services.nodes.get(request.nodeId);
  /** @type {UpdateRequest} */
  const next = {
    ...request,
    state: 'queued',
    detail: null,
    drained: !node.draining,
  };
  const saved = await replaceRequest(ctx.services, request, next);

  if (!saved) {
    return request;
  }

  // Saved before the drain, as an apply does, so a drain is never left with
  // no request to undo it.
  if (next.drained) {
    await ctx.services.nodes.setDraining(request.nodeId, true, {
      by: approval.decidedBy ?? 'updates',
    });
  }

  return next;
};
