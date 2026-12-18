import { randomUUID } from 'node:crypto';

import { conflict, invalid, notFound } from '#core/errors.mjs';

import { busyJobs, busyText } from './apply.mjs';
import { SYSTEM_NODE_TARGET, SYSTEM_PACKAGES_TARGET } from './constants.mjs';
import { addRequest, getReport, getRequest } from './state.mjs';
import {
  fileNodeApproval,
  fileSystemApproval,
  withdrawApproval,
} from './system-approval.mjs';
import { checkPackages, HelperError } from './system-helper.mjs';
import { INSTALL_HELPER } from './system-updates.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { SystemPackage, SystemUpdates, UpdateItem, UpdateRequest } from './types.d.ts' */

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
      return `the system update helper on ${name} was installed for another user or data folder, or by an older Vespiary: run ${command} there again`;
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

  await assertIdle(ctx, { node, body });

  return report.system.packages;
};

/**
 * Refuses a request while another is pending on the node or, for `now`,
 * while a job runs there.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, body: any }} input - The node
 * and the request body
 * @returns {Promise<void>}
 */
const assertIdle = async (ctx, { node, body }) => {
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
};

/**
 * The Node.js item a Node.js update would cover: refused unless the target
 * was typed to confirm, the node's helper is installed, its Node.js is a
 * nodejs.org release folder the helper can switch, a newer release of its
 * line is known (the version asked for, if any, must be that one), and
 * nothing else is pending.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, body: any }} input - The node
 * and the request body
 * @returns {Promise<{ from: string | null, to: string }>} The versions
 */
const assertNodeApplicable = async (ctx, { node, body }) => {
  if (body.confirm !== body.target) {
    throw invalid(`type ${body.target} to confirm the update`);
  }

  const report = await getReport(ctx.services, node.id);
  const item = report?.items.find(entry => entry.id === SYSTEM_NODE_TARGET);

  if (!report?.system || !item) {
    throw notFound(
      `${node.name} has not reported its Node.js: check for updates first`
    );
  }

  assertNodeItem(item, { system: report.system, name: node.name, body });
  await assertIdle(ctx, { node, body });

  return {
    from: item.installed,
    to: /** @type {string} */ (item.latest),
  };
};

/**
 * Refuses a Node.js item the helper cannot update: the helper is not
 * installed, Node.js is not a nodejs.org release folder it can switch, the
 * daemon waits for a restart onto the last update, no newer release is
 * known, or the version asked for is not that one.
 *
 * @param {UpdateItem} item - The node's Node.js, as last reported
 * @param {{ system: SystemUpdates, name: string, body: any }} input - The
 * node's helper, its name and the request body
 * @returns {void}
 */
const assertNodeItem = (item, { system, name, body }) => {
  const problem = helperProblem(system, name);

  if (problem || !item.applicable || item.install !== 'tarball') {
    throw conflict(
      problem ??
        `Vespiary does not update Node.js on ${name}: ${item.note ?? item.command ?? 'it is not from a nodejs.org release folder'}`,
      { command: item.command ?? system.install ?? INSTALL_HELPER }
    );
  }

  // One update at a time: only the restart shows the last one runs.
  if (item.restartPending) {
    throw conflict(
      `the daemon on ${name} still runs the Node.js before the last update: restart it first`,
      { command: item.command }
    );
  }

  if (item.state !== 'outdated' || !item.latest) {
    throw conflict(`Node.js on ${name} has no newer release`);
  }

  if (body.version !== undefined && body.version !== item.latest) {
    throw invalid(
      `Node.js updates to the latest release of its line, ${item.latest}`
    );
  }
};

/**
 * Files the approval of a Node.js update and saves the request, which waits
 * for it, as a system package upgrade does. Runs under the node's lock.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, body: any, actor: { by: string,principal?:string } }}
 * input - The node, the request body and who asked
 * @returns {Promise<UpdateRequest>} The request as saved
 */
export const queueNodeRequest = async (ctx, { node, body, actor }) => {
  const { from, to } = await assertNodeApplicable(ctx, { node, body });
  const approval = await fileNodeApproval(ctx, {
    node,
    from,
    to,
    by: actor.by,
    requesterId: actor.principal,
  });

  return saveWaiting(ctx, {
    node,
    approval,
    request: {
      target: SYSTEM_NODE_TARGET,
      version: to,
      mode: body.mode,
      requestedBy: actor.by,
    },
  });
};

/**
 * Saves a request that waits for its approval; one that cannot be saved
 * withdraws its approval.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, approval: { id: string, ref: string }, request: Pick<UpdateRequest, 'target' | 'version' | 'mode' | 'requestedBy' | 'packages'> }}
 * input - The node, its approval and the request
 * @returns {Promise<UpdateRequest>} The request as saved
 */
const saveWaiting = async (ctx, { node, approval, request }) => {
  /** @type {UpdateRequest} */
  const pending = {
    id: randomUUID(),
    nodeId: node.id,
    ...request,
    requestedAt: ctx.clock.now(),
    drained: false,
    state: 'approval',
    detail: `waiting for approval ${approval.ref}`,
    approval: { id: approval.id, ref: approval.ref },
  };
  const added = await addRequest(ctx.services, pending);

  if (!added) {
    await withdrawApproval(ctx, pending, 'vespiary');

    throw conflict(`${node.name} already has an update pending`);
  }

  return pending;
};

/**
 * Files the approval of a system package upgrade and saves the request,
 * which waits for it. The node is drained only once it is approved. Runs
 * under the node's lock; a request that cannot be saved withdraws its
 * approval.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ node: { id: string, name: string }, body: any, actor: { by: string,principal?:string } }}
 * input - The node, the request body and who asked
 * @returns {Promise<UpdateRequest>} The request as saved
 */
export const queueSystemRequest = async (ctx, { node, body, actor }) => {
  const packages = await assertSystemApplicable(ctx, { node, body });
  const approval = await fileSystemApproval(ctx, {
    node,
    packages,
    by: actor.by,
    requesterId: actor.principal,
  });

  return saveWaiting(ctx, {
    node,
    approval,
    request: {
      target: SYSTEM_PACKAGES_TARGET,
      version: 'latest',
      mode: body.mode,
      requestedBy: actor.by,
      packages,
    },
  });
};
