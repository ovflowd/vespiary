import { RUNNER_SCOPE_PREFIX } from './constants.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ReconcilerDeps, RunnerPool, RunnerSlot } from '#runners/types.d.ts' */

/**
 * The token scope of one runner slot.
 *
 * @param {{ id: string }} pool - The pool
 * @param {{ n: number }} slot - The slot
 * @returns {string} The scope
 */
export const slotScope = (pool, slot) =>
  `${RUNNER_SCOPE_PREFIX}${pool.id}/${slot.n}`;

/**
 * Gives an idle slot a fresh MCP token when its last session used the old
 * one: the reset script deletes the file after each session.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, slot: RunnerSlot, path: string }} target - The
 * slot and its `.claude.json`
 * @returns {Promise<void>}
 */
export const rotateToken = async (ctx, deps, { pool, slot, path }) => {
  const url = ctx.url();
  const present = await deps.files.exists(path);

  if (!url || (present && slot.tokenId)) {
    return;
  }

  const scope = slotScope(pool, slot);

  await ctx.services.tokens.revokeScope(scope);

  const token = await ctx.services.tokens.create({
    label: `runner ${pool.name}/${slot.n}`,
    role: 'runner',
    scope,
  });
  const config = {
    mcpServers: {
      vespiary: {
        type: 'http',
        url: `${url}/mcp`,
        headers: { Authorization: `Bearer ${token.token}` },
      },
    },
  };

  await deps.files.write(path, `${JSON.stringify(config, null, 2)}\n`, 0o640);
  await ctx.services.runners.setSlotToken(pool.id, slot.n, token.id);
};

/**
 * Takes a slot's MCP access away: the file and its token.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, slot: RunnerSlot, path: string }} target - The
 * slot and its `.claude.json`
 * @returns {Promise<void>}
 */
export const dropToken = async (ctx, deps, { pool, slot, path }) => {
  await deps.files.remove(path);

  if (slot.tokenId) {
    await ctx.services.tokens.revokeScope(slotScope(pool, slot));
    await ctx.services.runners.setSlotToken(pool.id, slot.n, null);
  }
};
