import { getQueue, getRemoteQueue } from '#cluster/queue.mjs';
import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { minimalEnv } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { cutStart } from '#core/text.mjs';
import { stripHomeWrites } from '#executor/home-writes.mjs';
import { orchestratorSpecs } from '#orchestrator/instances.mjs';
import {
  AGENTS,
  parseAgentList,
  planAgentInstall,
} from '#providers/install-plan.mjs';

import {
  MAX_ERROR_CHARS,
  SYSTEM_NODE_TARGET,
  SYSTEM_PACKAGES_TARGET,
} from './constants.mjs';
import { npmPrefixOf } from './npm-install.mjs';
import {
  cancelledBy,
  closeRequest,
  dropRequest,
  getReport,
  getRequest,
  replaceRequest,
  saveReport,
  withNodeLock,
} from './state.mjs';
import { settleApproval } from './system-approval.mjs';
import { runNodeUpdate, runSystemUpdate } from './system-updates.mjs';
import { extractVersion } from './versions.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ApplyResult,
 *   UpdateItem,
 *   UpdateRequest,
 *   UpdatesDeps,
 * } from './types.d.ts'
 */

/**
 * The agent name of an `agent:<name>` target.
 *
 * @param {string} target - The target
 * @returns {'claude' | 'codex' | null} The agent, or null for another kind
 */
export const agentOf = target => {
  const name = target.startsWith('agent:') ? target.slice(6) : '';

  return name === 'claude' || name === 'codex' ? name : null;
};

/**
 * Jobs on a node that run a provider's CLI, which an update must not replace
 * under them, or every job on it for a system package upgrade.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} nodeId - The node
 * @param {string | null} provider - The provider, or null for every job
 * @returns {Promise<number>} How many there are
 */
export const busyJobs = async (ctx, nodeId, provider) => {
  const jobs = await getQueue(ctx).leasedBy(nodeId);

  return jobs.filter(job => provider === null || job.provider === provider)
    .length;
};

/**
 * What jobs an update waits for, in words.
 *
 * @param {number} busy - How many
 * @param {string | null} provider - Their provider, or null for any
 * @returns {string} e.g. `2 job(s) use claude`
 */
export const busyText = (busy, provider) =>
  provider ? `${busy} job(s) use ${provider}` : `${busy} job(s) run`;

/**
 * A note for the owner when orchestrators on this node run the CLI that was
 * just updated: their sessions keep the old binary until they restart.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} provider - The provider updated
 * @returns {Promise<string | undefined>} The note, if it applies
 */
const orchestratorNote = async (ctx, provider) => {
  if (!ctx.isLeader()) {
    return undefined;
  }

  const settings = await ctx.services.settings.get('orchestrator');
  const restarts = orchestratorSpecs(settings)
    .filter(spec => spec.enabled !== false && spec.provider === provider)
    .map(spec =>
      spec.id === MAIN_ORCHESTRATOR
        ? 'vespiary orchestrator restart'
        : shellJoin(['vespiary', 'orchestrators', 'restart', spec.id])
    );

  if (!restarts.length) {
    return undefined;
  }

  return `the orchestrators on it keep the old version until they restart (${restarts.join(', ')})`;
};

/**
 * Runs the install of one agent CLI with the method and prefix it was found
 * in.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {UpdateItem} item - The CLI as last scanned
 * @param {string} version - The version to install
 * @returns {Promise<{ ok: boolean, version: string | null, error?: string }>}
 * The outcome
 */
const installAgent = async (deps, item, version) => {
  const name = agentOf(item.id);

  if (!name || !item.path) {
    return {
      ok: false,
      version: null,
      error: `${item.id} is not an agent CLI`,
    };
  }

  const [request] = parseAgentList([`${name}@${version}`]);
  // The daemon's own environment minus secrets: npm and the vendor installer
  // never see provider credentials.
  const env = minimalEnv(deps.env);
  const prefix =
    item.install === 'npm' ? npmPrefixOf(item.path, AGENTS[name].npm) : null;

  if (!request || (item.install === 'npm' && !prefix)) {
    return {
      ok: false,
      version: null,
      error: 'cannot tell where it is installed',
    };
  }

  const [step] = planAgentInstall([request], {
    method: item.install === 'native' ? 'native' : 'npm',
    prefix: prefix ?? '',
    env,
  });

  if (!step) {
    return { ok: false, version: null, error: 'nothing to install' };
  }

  const result = await deps.install(step, env);

  return {
    ok: result.ok,
    version: extractVersion(result.version),
    ...(result.error ? { error: cutStart(result.error, MAX_ERROR_CHARS) } : {}),
  };
};

/**
 * Saves a request's new state when it changed, unless another process
 * sharing the store changed or dropped it since it was read.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest} request - The request as read
 * @param {Pick<UpdateRequest, 'state' | 'detail'>} next - Its new state
 * @returns {Promise<UpdateRequest | null>} The request as saved, or null
 * when it changed meanwhile
 */
const moveTo = async (ctx, request, next) => {
  if (request.state === next.state && request.detail === next.detail) {
    return request;
  }

  const updated = { ...request, ...next };
  const saved = await replaceRequest(ctx.services, request, updated);

  return saved ? updated : null;
};

/**
 * Whether this node is draining as the primary sees it, which is what
 * leases go by. A satellite's own flag copies the primary's only every
 * heartbeat, so a node undrained there would otherwise still look drained
 * here for a while, and take jobs that use the CLI while it is replaced.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<boolean>} Whether it is draining
 */
const drainingNow = async ctx => {
  const client = getRemoteQueue(ctx);

  if (client) {
    const { draining } = await client.nodeHeartbeat();

    return draining;
  }

  const node = await ctx.services.nodes.get(ctx.nodeId);

  return node.draining;
};

/**
 * Whether a request may run now: not cancelled from another member, its node
 * draining, and no job uses the CLI. Records why it waits otherwise.
 *
 * The node must be draining whoever drained it, or the primary could lease a
 * job that uses the CLI while it is replaced. The undrain route refuses while
 * a request is pending, so once seen draining here, the node stays drained
 * until the request closes; one undrained some other way waits until it is
 * drained again or the request is cancelled. Runs under the node's lock on
 * the request as stored, so a cancel that landed meanwhile wins.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest} pending - The request as first read
 * @param {string | null} provider - The CLI's provider, or null to wait for
 * every job
 * @returns {Promise<UpdateRequest | null>} The request, now running, or null
 * while it waits or once it was cancelled
 */
const readyToRun = (ctx, pending, provider) =>
  withNodeLock(ctx.nodeId, async () => {
    const request = await getRequest(ctx.services, ctx.nodeId);

    if (request?.id !== pending.id) {
      return null;
    }

    const by = await cancelledBy(ctx.services, request);

    if (by) {
      await closeRequest(ctx.services, request, null, { actor: by });

      return null;
    }

    const draining = await drainingNow(ctx);

    if (!draining) {
      await moveTo(ctx, request, {
        state: 'draining',
        detail: request.drained
          ? 'waiting for the node to drain (if it was undrained, drain it or cancel)'
          : 'the node was undrained: drain it again or cancel the update',
      });

      return null;
    }

    const busy = await busyJobs(ctx, ctx.nodeId, provider);

    if (busy > 0) {
      await moveTo(ctx, request, {
        state: 'waiting',
        detail: busyText(busy, provider),
      });

      return null;
    }

    return moveTo(ctx, request, { state: 'running', detail: null });
  });

/**
 * Installs the CLI, turning anything the install throws (a download that
 * failed, a version the installer refuses) into a failed outcome: a request
 * left running would install again every round and keep its node drained.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {UpdateItem} item - The CLI as last scanned
 * @param {string} version - The version to install
 * @returns {Promise<{ ok: boolean, version: string | null, error?: string }>}
 * The outcome
 */
const tryInstallAgent = async (deps, item, version) => {
  try {
    const outcome = await installAgent(deps, item, version);

    return outcome;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      version: null,
      error: cutStart(message, MAX_ERROR_CHARS),
    };
  }
};

/**
 * The outcome of a pending request on this node: refused when the daemon may
 * not update the target, else installed once the node drained and no job
 * uses the CLI. Comes with the request as last stored, which is the one to
 * close.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ deps: UpdatesDeps, pending: UpdateRequest, item: UpdateItem | undefined }}
 * input - The system, the request and the target as last scanned
 * @returns {Promise<{ request: UpdateRequest, outcome: Omit<ApplyResult, 'requestId' | 'target' | 'from' | 'at'> } | null>}
 * The request and its outcome, or null while it waits
 */
const outcomeOf = async (ctx, { deps, pending, item }) => {
  if (
    pending.target === SYSTEM_PACKAGES_TARGET ||
    pending.target === SYSTEM_NODE_TARGET
  ) {
    return systemOutcome(ctx, { deps, pending });
  }

  const provider = agentOf(pending.target);

  if (!provider || !item?.applicable) {
    return {
      request: pending,
      outcome: {
        ok: false,
        to: null,
        error: `${pending.target} cannot be updated by the daemon on this node`,
      },
    };
  }

  const request = await readyToRun(ctx, pending, provider);

  if (!request) {
    return null;
  }

  ctx.log.info(
    { target: request.target, version: request.version },
    'applying an update'
  );

  const outcome = await tryInstallAgent(deps, item, request.version);
  await stripHomeWrites(ctx);
  const note = await orchestratorNote(ctx, provider);

  return {
    request,
    outcome: {
      ok: outcome.ok,
      to: outcome.version,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(note ? { note } : {}),
    },
  };
};

/**
 * The outcome of a system package upgrade or a Node.js update once the node
 * drained and no job runs there, from the root helper. A request handed over by the primary
 * was approved there; one of this store moves on once its approval is
 * decided.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ deps: UpdatesDeps, pending: UpdateRequest }} input - The system
 * and the request
 * @returns {Promise<{ request: UpdateRequest, outcome: Omit<ApplyResult, 'requestId' | 'target' | 'from' | 'at'> } | null>}
 * The request and its outcome, or null while it waits
 */
const systemOutcome = async (ctx, { deps, pending }) => {
  if (pending.state === 'approval') {
    if (!getRemoteQueue(ctx)) {
      await withNodeLock(ctx.nodeId, async () => {
        const stored = await getRequest(ctx.services, ctx.nodeId);

        if (stored?.id === pending.id && stored.state === 'approval') {
          await settleApproval(ctx, stored);
        }
      });
    }

    return null;
  }

  const request = await readyToRun(ctx, pending, null);

  if (!request) {
    return null;
  }

  ctx.log.info(
    {
      target: request.target,
      version: request.version,
      packages: request.packages?.map(entry => entry.name),
    },
    'running the system update helper'
  );

  const run =
    request.target === SYSTEM_NODE_TARGET ? runNodeUpdate : runSystemUpdate;
  let outcome;

  try {
    outcome = await run(deps, { home: ctx.paths.home, request });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    outcome = { ok: false, error: cutStart(message, MAX_ERROR_CHARS) };
  }

  return { request, outcome: { to: null, ...outcome } };
};

/**
 * Applies this node's pending request once it may, rescans and records the
 * outcome. A satellite's primary closes the request when the next sync
 * carries the outcome; other nodes close it here.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ deps: UpdatesDeps, rescan: () => Promise<unknown> }} runner - The
 * system and a rescan of this node
 * @returns {Promise<ApplyResult | null>} The outcome, or null when nothing ran
 */
export const runPendingRequest = async (ctx, { deps, rescan }) => {
  const pending = await getRequest(ctx.services, ctx.nodeId);

  if (!pending) {
    return null;
  }

  const report = await getReport(ctx.services, ctx.nodeId);
  const item = report?.items.find(entry => entry.id === pending.target);
  const ran = await outcomeOf(ctx, { deps, pending, item });

  if (!ran) {
    return null;
  }

  /** @type {ApplyResult} */
  const result = {
    requestId: pending.id,
    target: pending.target,
    from: item?.installed ?? null,
    at: ctx.clock.now(),
    ...ran.outcome,
  };

  ctx.log[result.ok ? 'info' : 'warn'](
    {
      target: result.target,
      from: result.from,
      to: result.to,
      error: result.error,
    },
    result.ok ? 'update applied' : 'update failed'
  );

  try {
    await rescan();
  } catch (error) {
    // The outcome is recorded on the last report all the same: a request
    // left open would install again on the next round.
    ctx.log.warn({ err: error }, 'rescan after an update failed');
  }

  const fresh = await getReport(ctx.services, ctx.nodeId);

  if (fresh) {
    await saveReport(ctx.services, { ...fresh, last: result });
  }

  if (getRemoteQueue(ctx)) {
    await dropRequest(ctx.services, ctx.nodeId);
  } else {
    await closeRequest(ctx.services, ran.request, result);
  }

  return result;
};
