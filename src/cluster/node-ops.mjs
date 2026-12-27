import { notFound } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readFrom } from '#core/file-follow.mjs';
import { readTailOrGzipped } from '#core/file-tail.mjs';
import { JOB_LOG_FILE } from '#core/paths.mjs';
import { VERSION } from '#core/version.mjs';
import { savedPacks } from '#executor/saved-pack.mjs';
import { nodeJanitorOps } from '#janitor/registry.mjs';
import { nodeModelOps } from '#providers/local/registry.mjs';
import { nodeLoginOps } from '#providers/primary-logins.mjs';
import { nodeCiOps } from '#runners/github/node-ops.mjs';

import { TUNNEL_LOG_BYTES } from './constants.mjs';
import { nodeFileShare } from './files/node.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JobFileKind, TunnelHandlers } from './types.d.ts' */

/** Lines a `logs` call returns when it names neither a tail nor an offset. */
const DEFAULT_TAIL = 200;

/**
 * The answers a node gives its primary over the tunnel: its health, its own
 * status, the output and stderr of jobs it ran, which stay on the node, the
 * folders its own config shares, its janitor, the GitHub Actions slots root
 * installed on it, its local models, and the sign-ins of its primary's
 * accounts. Every parameter was checked against `OP_PARAMS` already.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {TunnelHandlers} The handlers
 */
export const createNodeOps = ctx => {
  const startedAt = ctx.clock.now();

  /**
   * How long this daemon has run.
   *
   * @returns {number} The uptime in ms
   */
  const uptimeMs = () => Math.max(0, ctx.clock.now() - startedAt);

  return {
    ...nodeFileShare(ctx),
    'git.saved': savedPacks(ctx),
    ...nodeJanitorOps(ctx),
    ...nodeCiOps(ctx),
    ...nodeModelOps(ctx),
    ...nodeLoginOps(ctx),

    /**
     * The node's liveness, as seen from the inside.
     *
     * @returns {Promise<object>} Version, uptime and the node's clock
     */
    async health() {
      return {
        ok: true,
        version: VERSION,
        uptimeMs: uptimeMs(),
        time: ctx.clock.now(),
      };
    },

    /**
     * The node's own view of itself.
     *
     * @returns {Promise<object>} Its row, version, platform and uptime
     */
    async status() {
      const self = await ctx.services.nodes.get(ctx.nodeId);

      return {
        nodeId: self.id,
        name: self.name,
        version: VERSION,
        platform: process.platform,
        capabilities: self.capabilities,
        draining: self.draining,
        capacity: self.capacity,
        stats: self.stats ?? {},
        uptimeMs: uptimeMs(),
      };
    },

    /**
     * The tail of a job file, or what was appended since an offset. Only
     * jobs whose folder exists here, that is jobs this node ran.
     *
     * @param {{ jobId: string, kind: JobFileKind, tail?: number, offset?: number, before?:number, follow?:boolean,final?:boolean }}
     * params - The job, which file, and a tail or an offset
     * @returns {Promise<object>} The text, with the file size or new offset
     */
    async logs(params) {
      const files = ctx.paths.job(params.jobId);
      const path = files[JOB_LOG_FILE[params.kind]];
      const known = await pathExists(files.dir);

      if (!known) {
        throw notFound(`job ${params.jobId} did not run on this node`);
      }

      if (params.offset !== undefined) {
        const chunk = await readFrom(path, params.offset, {
          final: params.final,
          maxBytes: TUNNEL_LOG_BYTES,
        });

        return { text: chunk.text, offset: chunk.offset };
      }

      const tail = await readTailOrGzipped(path, params.tail ?? DEFAULT_TAIL, {
        follow: params.follow,
        before: params.before,
        maxBytes: TUNNEL_LOG_BYTES,
      });

      return tail;
    },
  };
};
