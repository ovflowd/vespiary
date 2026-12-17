/** @import { CommandContext } from '../types.d.ts' */

/** Slot states that hold a live session; a running Codex server may too. */
const LIVE_STATES = ['busy', 'starting', 'stopping'];
const CODEX_LIVE_STATES = [...LIVE_STATES, 'running', 'degraded'];

/**
 * How many slots of a pool hold live work: all of them, one, or those
 * above a size.
 *
 * @param {any} pool - The pool with its slots
 * @param {{ slot?: number, above?: number }} [which] - One slot, or the
 * slots above a number
 * @returns {number} The count
 */
const liveCount = (pool, which = {}) => {
  const states = pool.kind === 'codex' ? CODEX_LIVE_STATES : LIVE_STATES;

  return pool.slots.filter(
    (/** @type {any} */ item) =>
      (which.slot === undefined || item.n === which.slot) &&
      item.n > (which.above ?? 0) &&
      states.includes(item.status?.state)
  ).length;
};

/**
 * Whether an action ends live work, as the API decides (`endsLiveWork`):
 * a stop always; for Codex also a drain, a restart, and a start of a
 * failed pool, since turns run inside the server.
 *
 * @param {any} pool - The pool
 * @param {string} action - The action
 * @returns {boolean} Whether to ask first
 */
const endsLiveWork = (pool, action) =>
  action === 'stop' ||
  (pool.kind === 'codex' &&
    (action === 'drain' ||
      action === 'restart' ||
      (action === 'start' && pool.status?.state === 'failed')));

/**
 * Asks before shrinking a Codex pool, which stops and resets the instances
 * it drops. Other changes pass without a question.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool as it is
 * @param {number | undefined} instances - The size asked for
 * @returns {Promise<boolean>} Whether the change needs `force`
 */
export const confirmShrink = async (ctx, pool, instances) => {
  if (
    pool.kind !== 'codex' ||
    instances === undefined ||
    instances >= pool.instances
  ) {
    return false;
  }

  const live = liveCount(pool, { above: instances });
  const ends =
    live > 0 ? `, and Codex turns running on ${live} of them end` : '';

  await ctx.confirm(
    `Instances ${instances + 1} to ${pool.instances} of ${pool.name} stop and are reset: their ChatGPT login, paired devices and files are deleted${ends}. Go on?`
  );

  return true;
};

/**
 * Asks before an action that ends live work (`endsLiveWork`), naming what
 * ends. A restart reaches every instance, whatever slot was named.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool as it is
 * @param {{ action: string, slot: number | undefined, target: string }}
 * what - The action, the slot it names, and how the user named it
 * @returns {Promise<boolean>} Whether the action needs `force`
 */
export const confirmEnding = async (ctx, pool, { action, slot, target }) => {
  const restart =
    action === 'restart' ||
    (action === 'start' && pool.status?.state === 'failed');
  const live = liveCount(pool, restart ? {} : { slot });

  if (!endsLiveWork(pool, action) || live === 0) {
    return false;
  }

  /** @type {Record<string, string>} */
  const questions = {
    codex: `${action} ends the Codex turns of ${live} running instance(s) of ${pool.name} (the app-server lets them finish for up to 5 minutes, the foreground mode ends them at once). Go on?`,
    github: `${live} running workflow job(s) on ${target} are cancelled now. Stop anyway?`,
  };
  const question = questions[pool.kind];

  await ctx.confirm(
    question ??
      `${live} live session(s) on ${target} end now and lose uncommitted work. Stop anyway?`
  );

  return true;
};

/**
 * What to say after a change a running Codex instance reads only when it
 * starts: its launch, its other options, or its MCP access. Its turns run
 * inside the server, so Vespiary never restarts it for that by itself.
 *
 * @param {any} pool - The pool as it was
 * @param {{ mcp?: boolean, options?: Record<string, unknown> }} patch - The
 * change
 * @returns {string | null} The note, or null when none is due
 */
export const codexRestartNote = (pool, patch) => {
  if (
    pool.kind !== 'codex' ||
    (patch.mcp === undefined && patch.options === undefined)
  ) {
    return null;
  }

  const live = liveCount(pool);

  return live > 0
    ? `${live} running instance(s) of ${pool.name} keep the old options and MCP access until they restart: vespiary runners restart ${pool.name} (it asks first, since running turns end)`
    : null;
};

/**
 * Changes a pool, asking first when a shrink resets Codex instances, and
 * says when running Codex instances need a restart to see the change.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ get(path: string): Promise<any>, patch(path: string,
 * body: unknown): Promise<any> }} client - The daemon
 * @param {string} pool - The pool's name or id
 * @param {{ instances?: number, mcp?: boolean,
 * options?: Record<string, unknown> }} patch - The change
 * @returns {Promise<{ body: any, note: string | null }>} The pool after the
 * change, and the note to show
 */
export const patchPool = async (ctx, client, pool, patch) => {
  const path = `/runners/${encodeURIComponent(pool)}`;
  const current = await client.get(path);
  const force = await confirmShrink(ctx, current, patch.instances);
  const body = await client.patch(
    `${path}${force ? '?force=true' : ''}`,
    patch
  );

  return { body, note: codexRestartNote(current, patch) };
};
