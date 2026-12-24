import { quoted } from '#access/sensitive.mjs';
import { readWithoutTerms } from '#integrations/terms.mjs';
import { addPoolSchema } from '#services/runner-schemas.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { SensitiveAction, SensitiveLine } from '#access/sensitive.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** @typedef {(ctx: ModuleContext, request: FastifyRequest) => SensitiveAction | Promise<SensitiveAction>} ActionReader */

/** @type {SensitiveLine[]} */
const lines = ['commands'];

/**
 * Adding a pool, before the review of terms that comes with it is used up.
 *
 * @type {ActionReader}
 */
const addsPool = (_ctx, request) => {
  const { name, kind } = readWithoutTerms(addPoolSchema, request);

  return {
    line: 'commands',
    sentence: `Add the runner pool ${quoted(name ?? kind)}`,
  };
};

/**
 * A change of the pool a route names.
 *
 * @param {string} before - The sentence up to the pool's name
 * @param {string} [after] - What follows the name
 * @returns {ActionReader} The action's reader
 */
const changesPool =
  (before, after = '') =>
  async (ctx, request) => {
    const { pool = '' } = /** @type {{ pool?: string }} */ (request.params);
    const { name } = await ctx.services.runners.getPool(pool);

    return {
      line: 'commands',
      sentence: `${before} ${quoted(name)}${after}`,
    };
  };

/**
 * What the routes of runner pools do that is on the list of sensitive
 * actions: a pool runs programs on this server that others can reach.
 */
export const POOL_ACTIONS = {
  add: { lines, action: addsPool },
  change: { lines, action: changesPool('Change the runner pool') },
  secret: {
    lines,
    action: changesPool('Replace the secret of the runner pool'),
  },
  pair: { lines, action: changesPool('Pair a device with the runner pool') },
  login: { lines, action: changesPool('Sign the runner pool', ' in') },
};
