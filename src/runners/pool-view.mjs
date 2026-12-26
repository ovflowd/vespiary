import { currentReceipt } from '#integrations/terms.mjs';

import { findKind } from './kinds.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RunnerPool } from './types.d.ts' */

/**
 * What a pool's options loosen, by its kind. A pool of a kind this
 * Vespiary does not know, or with options it no longer reads, still lists,
 * with none.
 *
 * @param {RunnerPool} pool - The pool
 * @returns {string[]} The warnings
 */
const poolWarnings = pool => {
  const kind = findKind(pool.kind);
  const options = kind?.options.safeParse(pool.options ?? {});

  return options?.success ? (kind?.warnings?.(options.data) ?? []) : [];
};

/**
 * A pool with its slots, for the API, what its options loosen, and whether
 * it is on the node that answers: sign-in and pairing of a Codex instance
 * run there only.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @returns {Promise<RunnerPool & { slots: unknown[], warnings: string[],
 * local: boolean, acceptance: unknown }>} The pool
 */
export const withSlots = async (ctx, pool) => {
  const slots = await ctx.services.runners.listSlots(pool.id);
  const acceptance = await currentReceipt(
    ctx.services,
    {
      kind: pool.kind === 'github' ? 'github-actions' : pool.kind,
      ref: pool.id,
    },
    true
  );

  return {
    ...pool,
    acceptance,
    warnings: poolWarnings(pool),
    local: pool.nodeId === ctx.nodeId,
    slots: slots.map(({ tokenId: _tokenId, ...slot }) => slot),
  };
};
