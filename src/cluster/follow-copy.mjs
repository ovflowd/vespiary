import {
  COPY_CONFIRM_MS,
  COPY_EVERY_BEATS,
  COPY_MAX_AGE_MS,
  KV_COPY_KEY,
  KV_NAMESPACE,
  NODE_COPY_FEATURE,
} from './constants.mjs';
import { copyAnswer, storedCopy } from './schemas.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { output } from 'zod' */
/** @import { RemoteQueueClient } from './types.d.ts' */

/** Codes with which a primary refuses this node or no longer knows it. */
const REFUSED = new Set(['E_UNAUTHENTICATED', 'E_FORBIDDEN', 'E_NOT_FOUND']);

/**
 * When the primary last answered, kept in memory: an unchanged copy is saved
 * again only hourly. After a restart the copy counts from what was saved.
 *
 * @type {WeakMap<ModuleContext['config'], { beats: number, answeredAt?: number }>}
 */
const states = new WeakMap();

/**
 * @param {Pick<ModuleContext, 'config'>} ctx - The satellite
 * @returns {{ beats: number, answeredAt?: number }} What this daemon knows
 */
const stateOf = ({ config }) => {
  const state = states.get(config) ?? { beats: 0 };
  states.set(config, state);

  return state;
};

/**
 * Deletes the copy, if there is one.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const dropCopy = async ctx => {
  delete stateOf(ctx).answeredAt;
  const row = await ctx.services.kv.get(KV_NAMESPACE, KV_COPY_KEY);

  if (row !== undefined) {
    await ctx.services.kv.delete(KV_NAMESPACE, KV_COPY_KEY);
  }
};

/**
 * Deletes the copy when the primary refused this node. Anything else, such as
 * a primary that is away, leaves it.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {unknown} error - What a call to the primary failed with
 * @param {Logger} log - Where a failure to delete goes
 * @returns {Promise<void>}
 */
export const dropRefusedCopy = async (ctx, error, log) => {
  if (!REFUSED.has(/** @type {{ code?: string }} */ (error)?.code ?? '')) {
    return;
  }

  try {
    await dropCopy(ctx);
  } catch (failure) {
    log.warn({ err: failure }, "could not delete the primary's copy");
  }
};

/**
 * The copy this node has, if it still may show it: one of this primary, which
 * answered within the last day. Any other is deleted.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {string} primary - The primary's address
 * @returns {Promise<(output<typeof storedCopy> & { answeredAt: number }) | null>}
 * The copy and when the primary last answered
 */
export const heldCopy = async (ctx, primary) => {
  const row = await ctx.services.kv.get(KV_NAMESPACE, KV_COPY_KEY);
  const held = storedCopy.safeParse(row).data;

  if (!held) {
    return null;
  }

  const answeredAt = stateOf(ctx).answeredAt ?? held.savedAt;

  if (
    held.primary !== primary ||
    ctx.clock.now() - answeredAt > COPY_MAX_AGE_MS
  ) {
    await dropCopy(ctx);

    return null;
  }

  return { ...held, answeredAt };
};

/**
 * Deletes a copy that is too old, also while the primary is away and no
 * heartbeat reaches it.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {string} primary - The primary's address
 * @param {Logger} log - Where a failure to delete goes
 * @returns {Promise<void>}
 */
export const expireCopy = async (ctx, primary, log) => {
  try {
    await heldCopy(ctx, primary);
  } catch (error) {
    log.warn({ err: error }, "could not look at the primary's copy");
  }
};

/**
 * Asks the primary for the copy and keeps it, written when it changed, and
 * hourly while it did not, or a restart during an outage would delete a copy
 * that was confirmed minutes ago. An answer this node cannot read leaves the
 * old one, which then ages.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {RemoteQueueClient} client - The primary's client
 * @param {Logger} log - Where a problem goes
 * @returns {Promise<void>}
 */
const askCopy = async (ctx, client, log) => {
  const held = await heldCopy(ctx, client.baseUrl);

  if (!client.supports(NODE_COPY_FEATURE)) {
    return;
  }

  const state = stateOf(ctx);

  if (state.beats++ % COPY_EVERY_BEATS !== 0) {
    return;
  }

  const answer = await client.copy(held?.digest);
  const read = copyAnswer.safeParse(answer);

  if (!read.success) {
    log.warn('the primary sent a copy of its jobs that this node cannot read');

    return;
  }

  const now = ctx.clock.now();

  if ('copy' in read.data) {
    await ctx.services.kv.set(KV_NAMESPACE, KV_COPY_KEY, {
      primary: client.baseUrl,
      digest: read.data.digest,
      savedAt: now,
      copy: read.data.copy,
    });
  } else if (!held) {
    return;
  } else if (now - held.savedAt >= COPY_CONFIRM_MS) {
    await ctx.services.kv.set(KV_NAMESPACE, KV_COPY_KEY, {
      primary: held.primary,
      digest: held.digest,
      savedAt: now,
      copy: held.copy,
    });
  }

  state.answeredAt = now;
};

/**
 * One round of the copy, with a heartbeat. It never fails the heartbeat.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {RemoteQueueClient} client - The primary's client
 * @param {Logger} log - Where a problem goes
 * @returns {Promise<void>}
 */
export const followCopy = async (ctx, client, log) => {
  try {
    await askCopy(ctx, client, log);
  } catch (error) {
    log.debug({ err: error }, "could not get the primary's copy");
    await dropRefusedCopy(ctx, error, log);
  }
};
