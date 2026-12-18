import { randomUUID } from 'node:crypto';

import { conflict, invalid, notFound } from '#core/errors.mjs';

import { busyJobs, busyText } from './apply.mjs';
import { SYSTEM_PACKAGES_TARGET } from './constants.mjs';
import { addRequest, getReport, getRequest } from './state.mjs';
import { fileSystemApproval, withdrawApproval } from './system-approval.mjs';
import { checkPackages, HelperError } from './system-helper.mjs';
import { INSTALL_HELPER } from './system-updates.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { SystemPackage, SystemUpdates, UpdateRequest } from './types.d.ts' */

/**
 * Why a node's helper cannot upgrade its packages, or null when it can.
 *
 * @param {SystemUpdates} system - The node's last report of it
 * @param {string} name - The node's name
 * @returns {string | null} The reason
 */
const helperProblem = (system, name) => {
  const command = system.install ?? INSTALL_HELPER;

  switch (system.helper) {
    case 'installed':
      return null;
    case 'missing':
      return `the system update helper is not installed on ${name}: run ${command} there, or the commands Updates shows`;
    case 'mismatch':
      return `the system update helper on ${name} was installed for another user or data folder: run ${command} there again`;
    default:
      return `${name} does not use apt, or runs in a container: Vespiary upgrades no system packages there`;
  }
};

/**
 * The packages a system upgrade of a node would cover: refused unless the
 * target was typed to confirm, the node's helper is installed, apt has
 * something newer, nothing else is pending, and (for `now`) no job runs.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, body: any }} input - The node
 * and the request body
 * @returns {Promise<SystemPackage[]>} The packages
 */
const assertSystemApplicable = async (ctx, { node, body }) => {
  if (body.confirm !== body.target) {
    throw invalid(`type ${body.target} to confirm the update`);
  }

  if (body.version !== undefined) {
    throw invalid(
      'system packages take no version: apt installs its candidates'
    );
  }

  const report = await getReport(ctx.services, node.id);

  if (!report?.system) {
    throw notFound(
      `${node.name} has not reported its system packages: check for updates first`
    );
  }

  const problem = helperProblem(report.system, node.name);

  if (problem) {
    throw conflict(problem, {
      command: report.system.install ?? INSTALL_HELPER,
    });
  }

  if (report.system.packages.length === 0) {
    throw conflict(`no system package on ${node.name} has an update`);
  }

  // A satellite's report is its own word: the approval names only what the
  // helper would take.
  try {
    checkPackages(report.system.packages.map(entry => entry.name));
  } catch (error) {
    if (error instanceof HelperError) {
      throw conflict(`${node.name} reported ${error.message}`);
    }

    throw error;
  }

  const pending = await getRequest(ctx.services, node.id);

  if (pending) {
    throw conflict(
      `${node.name} already has an update pending (${pending.target})`
    );
  }

  if (body.mode === 'now') {
    const busy = await busyJobs(ctx, node.id, null);

    if (busy > 0) {
      throw conflict(
        `${busyText(busy, null)} on ${node.name}: wait for them, or use after-drain`
      );
    }
  }

  return report.system.packages;
};

/**
 * Files the approval of a system package upgrade and saves the request,
 * which waits for it. The node is drained only once it is approved. Runs
 * under the node's lock; a request that cannot be saved withdraws its
 * approval.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, body: any, actor: { by: string } }}
 * input - The node, the request body and who asked
 * @returns {Promise<UpdateRequest>} The request as saved
 */
export const queueSystemRequest = async (ctx, { node, body, actor }) => {
  const packages = await assertSystemApplicable(ctx, { node, body });
  const approval = await fileSystemApproval(ctx, {
    node,
    packages,
    by: actor.by,
  });

  /** @type {UpdateRequest} */
  const pending = {
    id: randomUUID(),
    nodeId: node.id,
    target: SYSTEM_PACKAGES_TARGET,
    version: 'latest',
    mode: body.mode,
    requestedBy: actor.by,
    requestedAt: ctx.clock.now(),
    drained: false,
    state: 'approval',
    detail: `waiting for approval ${approval.ref}`,
    packages,
    approval: { id: approval.id, ref: approval.ref },
  };
  const added = await addRequest(ctx.services, pending);

  if (!added) {
    await withdrawApproval(ctx, pending, 'vespiary');

    throw conflict(`${node.name} already has an update pending`);
  }

  return pending;
};
