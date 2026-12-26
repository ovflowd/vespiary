import {
  endingText,
  endsLiveWork,
  liveSlots,
  restarts,
  runnerKind,
} from '#runners/kinds.mjs';

import { enc } from '../arguments.mjs';

/** @import { CommandContext } from '../types.d.ts' */

/**
 * Asks before shrinking a pool whose kind resets the slots it drops (Codex:
 * their login and paired devices). Other changes pass without a question.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool as it is
 * @param {number | undefined} instances - The size asked for
 * @returns {Promise<boolean>} Whether the change needs `force`
 */
const confirmShrink = async (ctx, pool, instances) => {
  const kind = runnerKind(pool.kind);

  if (
    kind.shrinkResets === null ||
    instances === undefined ||
    instances >= pool.instances
  ) {
    return false;
  }

  const live = liveSlots(pool.kind, pool.slots, { above: instances });
  const ends =
    live > 0 ? `, and the ${kind.work}s running on ${live} of them end` : '';

  await ctx.confirm(
    `${pool.name} drops ${kind.unit}s ${instances + 1} to ${pool.instances}, which stop and are reset: ${kind.shrinkResets}${ends}. Go on?`
  );

  return true;
};

/**
 * Asks before an action that ends live work (`endsLiveWork`), naming what
 * ends. A restart reaches every slot, whatever slot was named.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool as it is
 * @param {{ action: string, slot: number | undefined, target: string }}
 * what - The action, the slot it names, and how the user named it
 * @returns {Promise<boolean>} Whether the action needs `force`
 */
export const confirmEnding = async (ctx, pool, { action, slot, target }) => {
  const live = liveSlots(
    pool.kind,
    pool.slots,
    restarts(pool, action) ? {} : { slot }
  );

  if (!endsLiveWork(pool, action) || live === 0) {
    return false;
  }

  await ctx.confirm(
    `${action} ${target} ${endingText(runnerKind(pool.kind), live)}. Go on?`
  );

  return true;
};

/**
 * What to say after a change a running pool reads only when it starts: its
 * options; for a kind whose slots are long-running servers (Codex) its MCP
 * access, which other kinds hand out per session; and a new secret its kind
 * reads only then (Claude's orchestrator). Vespiary never restarts a pool
 * for that by itself, since a restart may end live work.
 *
 * @param {any} pool - The pool as it was
 * @param {{ mcp?: boolean, options?: Record<string, unknown> }} patch - The
 * change
 * @param {boolean} [secret] - Whether a new secret was stored
 * @returns {string | null} The note, or null when none is due
 */
export const restartNote = (pool, patch, secret = false) => {
  const kind = runnerKind(pool.kind);
  const atStart = kind.restartForOptions;
  const what = [
    atStart && patch.options !== undefined ? 'options' : null,
    atStart && patch.mcp !== undefined && kind.shape === 'standalone'
      ? 'MCP access'
      : null,
    secret && kind.secret?.readAtStart ? kind.secret.label : null,
  ].filter(item => item !== null);

  if (pool.desired !== 'running' || what.length === 0) {
    return null;
  }

  const asks = endsLiveWork(pool, 'restart')
    ? ` (it asks first, since running ${kind.work}s end)`
    : '';
  const last = what.pop();
  const listed = what.length > 0 ? `${what.join(', ')} and ${last}` : last;

  return `${pool.name} keeps its old ${listed} until it restarts: vespiary runners restart ${pool.name}${asks}`;
};

/**
 * Changes a pool, asking first when a shrink resets slots, and says when a
 * running pool needs a restart to see the change. A new secret goes before
 * the change, once the shrink is agreed: one the server refuses leaves the
 * pool as it was, never a GitHub pool that stopped using its git account
 * without a credential of its own.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ get(path: string): Promise<any>, patch(path: string,
 * body: unknown): Promise<any>, put(path: string, body: unknown):
 * Promise<any> }} client - The daemon
 * @param {string} pool - The pool's name or id
 * @param {{ patch: { instances?: number, mcp?: boolean,
 * options?: Record<string, unknown> }, secret?: string }} change - The
 * change, and the new secret if one was given
 * @returns {Promise<{ body: any, note: string | null }>} The pool after the
 * change, and the note to show
 */
export const patchPool = async (ctx, client, pool, { patch, secret }) => {
  const path = `/runners/${enc(pool)}`;
  const current = await client.get(path);
  const force = await confirmShrink(ctx, current, patch.instances);

  if (secret !== undefined) {
    await client.put(`${path}/secret`, { secret });
  }

  const body = await client.patch(
    `${path}${force ? '?force=true' : ''}`,
    patch
  );

  return { body, note: restartNote(current, patch, secret !== undefined) };
};
