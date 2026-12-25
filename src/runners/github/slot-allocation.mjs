import { scrubError } from '#core/scrub.mjs';
import { jobTotal, viewedJobCapacity } from '#executor/capacity.mjs';
import { backoff } from '#runners/github/pass.mjs';
import { startSlot } from '#runners/github/slot.mjs';
import { runsAgents } from '#services/nodes.mjs';

/** @import { GithubPass } from '#runners/github/pass.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { RunnerPool, RunnerSlot } from '#runners/types.d.ts' */
/** @import { GithubSlotStatus } from '#runners/github/types.d.ts' */

/** The longest start error kept on a slot: a satellite may have written it. */
const MAX_ERROR_TEXT = 500;

/**
 * How many more GitHub runners the node may start. A node that runs agents
 * shares its capacity between swarm jobs and every runner slot, warm ones
 * included; a node that only runs CI is bounded by the pool's count alone.
 * A satellite's limit is the one it reports, as it reads its own settings.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @param {NodeInfo} node - Its node
 * @returns {Promise<number>} How many may start
 */
const nodeRoom = async (ctx, pool, node) => {
  if (!runsAgents(node)) {
    return Number.POSITIVE_INFINITY;
  }

  const swarm = await ctx.services.settings.get('swarm');
  const capacity =
    node.id === ctx.nodeId
      ? (ctx.config?.cluster?.capacity ?? swarm.maxConcurrentJobs)
      : (jobTotal(
          viewedJobCapacity(node, { settings: null, runnerSlots: 0 })
        ) ?? 0);
  const held = await ctx.services.nodes.held();
  const inUse = await ctx.services.runners.slotsInUse(pool.nodeId);

  return capacity - (held.get(pool.nodeId) ?? 0) - inUse;
};

/**
 * Starts one slot. A start that fails (a satellite that timed out or
 * refused, systemd) backs that slot off and is recorded on it, so the pass
 * still records what it saw of every slot: the hook events a satellite has
 * already handed over are not lost.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ slot: RunnerSlot, next: GithubSlotStatus }} target - The slot
 * and its status (changed in place)
 * @param {{ prefix: string, node: string }} names - The name prefix and the
 * node's name
 * @returns {Promise<boolean>} Whether it started
 */
const tryStart = async (pass, target, names) => {
  const { next } = target;

  try {
    const started = await startSlot(pass, target, names);

    next.lastError = null;

    return started;
  } catch (error) {
    next.fastExits = (next.fastExits ?? 0) + 1;
    next.backoffUntil = pass.now + backoff(next.fastExits);
    next.lastError = scrubError(error, MAX_ERROR_TEXT);
    next.state = 'backoff';
    pass.log.warn(
      { err: next.lastError, slot: target.slot.n },
      'starting a GitHub runner failed'
    );

    return false;
  }
};

/**
 * Starts fresh runners in waiting slots while the pool may mint: it should
 * run, its node is not draining, GitHub can be asked, the scope passed its
 * check, the disk is above its floor, a verified runner is cached and the
 * node has room.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ slot: RunnerSlot, next: GithubSlotStatus }[]} waiting - The
 * slots that may start
 * @param {{ prefix: string, node: NodeInfo, lowDisk: boolean }} context
 * - The name prefix, the node and the disk check
 * @returns {Promise<void>}
 */
export const fillSlots = async (pass, waiting, context) => {
  const ready =
    pass.pool.desired === 'running' &&
    !context.node.draining &&
    pass.online &&
    !pass.blocked &&
    !context.lowDisk &&
    pass.memo.release.version !== null;

  if (!ready || waiting.length === 0) {
    return;
  }

  let room = await nodeRoom(pass.ctx, pass.pool, context.node);

  for (const target of waiting) {
    if (room <= 0) {
      return;
    }

    const started = await tryStart(pass, target, {
      prefix: context.prefix,
      node: context.node.name,
    });

    if (started) {
      room -= 1;
    }
  }
};
