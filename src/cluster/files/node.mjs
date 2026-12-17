import { homedir } from 'node:os';
import { join } from 'node:path';

import { FILE_LIMITS } from './constants.mjs';
import { createFileShare } from './share.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FileShare, FilesConfig } from './types.d.ts' */

/** @type {WeakMap<ModuleContext['config'], FileShare>} */
const shares = new WeakMap();

/** @type {FilesConfig} */
const NOTHING_SHARED = Object.freeze({
  roots: [],
  deny: [],
  limits: { ...FILE_LIMITS },
});

/**
 * This node's file share, one per daemon so its daily budget and finished
 * drops outlive a single call. It serves only what the node's own config
 * names, and only while the store says the node has `files`.
 *
 * @param {Pick<ModuleContext, 'config' | 'services' | 'paths' | 'nodeId' | 'clock' | 'log'>}
 * ctx - The node's module context
 * @returns {FileShare} The share's handlers
 */
export const nodeFileShare = ctx => {
  const known = shares.get(ctx.config);

  if (known) {
    return known;
  }

  const share = createFileShare({
    config: ctx.config.files ?? NOTHING_SHARED,
    home: homedir(),
    stagingDir: join(ctx.paths.files, 'staging', 'drops'),
    auditFile: join(ctx.paths.logs, 'files-audit.jsonl'),
    protectedPaths: [ctx.paths.home, ctx.config.configFile].filter(Boolean),
    clock: ctx.clock,
    log: ctx.log,

    /**
     * Whether an admin switched `files` on for this node, as the store (or
     * the satellite's mirror of the primary) says.
     *
     * @returns {Promise<boolean>} True when it is on
     */
    async enabled() {
      const self = await ctx.services.nodes.get(ctx.nodeId);

      return self.capabilities.includes('files');
    },
  });

  shares.set(ctx.config, share);

  return share;
};
