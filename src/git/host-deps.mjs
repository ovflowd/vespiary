/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FetchLike, HostDeps } from './types.d.ts' */

/**
 * @typedef {object} GitModuleOptions
 * @property {FetchLike} [fetch] - Reaches the hosts (tests pass a fake)
 * @property {string} [git] - The git binary for probes
 * @property {string} [gpg] - The gpg binary
 * @property {string} [sshKeygen] - The ssh-keygen binary
 */

/**
 * How git code reaches hosts and the clock in this daemon.
 *
 * @param {Pick<ModuleContext, 'clock'>} ctx - The module context
 * @param {GitModuleOptions} [options] - Overrides
 * @returns {HostDeps} fetch, the clock and the binaries
 */
export const hostDeps = (ctx, options = {}) => ({
  fetch: options.fetch ?? globalThis.fetch,
  now: ctx.clock.now.bind(ctx.clock),
  ...(options.git ? { git: options.git } : {}),
  ...(options.gpg ? { gpg: options.gpg } : {}),
  ...(options.sshKeygen ? { sshKeygen: options.sshKeygen } : {}),
});
