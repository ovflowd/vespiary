import { GIT_GRANTS_FEATURE } from '#cluster/constants.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { signWithProfile } from '#git/signing.mjs';

/** @import { GrantDeps } from '#git/grant.mjs' */
/** @import { GitModuleOptions } from '#git/host-deps.mjs' */
/** @import { GitGrant, GrantPurpose } from '#git/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TrackedJob } from '../types.d.ts' */

/** A grant with nothing in it: the node's own git setup applies. */
const EMPTY_GRANT = Object.freeze({
  identity: null,
  signing: null,
  transport: null,
  tools: null,
  notes: [],
});

/**
 * @typedef {object} GitGrants
 * @property {(item: TrackedJob, purpose: GrantPurpose) => Promise<GitGrant>}
 * grant - The job's grant from the store, or from the primary on a satellite
 * @property {(item: TrackedJob, kind: 'ssh' | 'gpg', data: Buffer) => Promise<string>}
 * sign - Signs a final commit with the key of the job's profile, on a node with
 * the store
 * @property {(item: TrackedJob) => Promise<void>} release - Revokes the
 * tokens minted for the job
 */
/**
 * Where the executor gets git grants: the store on standalone and member
 * nodes, the primary on a satellite, so a satellite commits and pushes with
 * the primary's accounts and profiles.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {GitModuleOptions} [hostOptions] - Host access, for tests
 * @returns {GitGrants} The grant source
 */
export const createGitGrants = (ctx, hostOptions = {}) => {
  const remote = getRemoteQueue(ctx);
  const log = ctx.log.child({ component: 'git' });
  /**
   * What the grant functions need on this node.
   *
   * @returns {GrantDeps} The dependencies
   */
  const deps = () => ({
    services: ctx.services,
    host: hostDeps(ctx, hostOptions),
    log,
  });

  return {
    /**
     * The job's grant.
     *
     * @param {TrackedJob} item - The job
     * @param {GrantPurpose} purpose - Cloning for the job, pushing, or only
     * committing
     * @returns {Promise<GitGrant>} The grant
     */
    async grant(item, purpose) {
      if (!remote) {
        const grant = await buildGrant(deps(), {
          jobId: item.id,
          projectId: item.state.job.projectId,
          purpose,
          mode: item.state.job.mode,
          baseRef: item.state.job.baseRef,
          job: item.state.job,
        });

        return grant;
      }

      // A primary older than git profiles has no grant route: the
      // satellite's own executor settings apply, as before. Any other
      // failure fails the job rather than commit with the wrong identity.
      if (remote.supports(GIT_GRANTS_FEATURE) === false) {
        return { ...EMPTY_GRANT, notes: [] };
      }

      const grant = await remote.gitGrant(item.id, item.token, purpose);

      return grant;
    },

    /**
     * Signs a final commit with the key Vespiary holds.
     *
     * @param {TrackedJob} item - The job
     * @param {'ssh' | 'gpg'} kind - The profile's kind of key
     * @param {Buffer} data - The commit
     * @returns {Promise<string>} The armored signature
     */
    async sign(item, kind, data) {
      const { signature } = await signWithProfile(
        deps(),
        {
          jobId: item.id,
          projectId: item.state.job.projectId,
          via: 'executor',
        },
        { format: kind === 'gpg' ? 'openpgp' : 'ssh', data }
      );
      return signature;
    },

    /**
     * Revokes the tokens minted for the job.
     *
     * @param {TrackedJob} item - The job
     * @returns {Promise<void>}
     */
    async release(item) {
      if (remote) {
        if (remote.supports(GIT_GRANTS_FEATURE) !== false) {
          await remote.gitRelease(item.id, item.token);
        }

        return;
      }

      await releaseGrants(deps(), item.id);
    },
  };
};
