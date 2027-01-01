import { guardedFetch } from '#src/githosts/network.mjs';
import { inOpenTransaction } from '#store/open-transactions.mjs';

import { createKeyCache } from './key-listing.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FetchLike, HostDeps } from './types.d.ts' */

/**
 * @typedef {object} GitModuleOptions
 * @property {FetchLike} [fetch] - Reaches the hosts (tests pass a fake)
 * @property {string} [git] - The git binary for probes
 * @property {string} [gpg] - The gpg binary
 * @property {string} [sshKeygen] - The ssh-keygen binary
 * @property {string} [gh] - The gh binary for gh sign-ins
 * @property {string} [glab] - The glab binary for glab sign-ins
 */

/**
 * How git code reaches hosts and the clock in this daemon, with one cache of
 * public key listings, so checks spend little of a host's rate limit.
 *
 * @param {Pick<ModuleContext, 'clock'> & Partial<Pick<ModuleContext, 'paths' | 'config' | 'nodeId'>> & {services?: Pick<ModuleContext['services'],'settings'>}}
 * ctx - The module context
 * @param {GitModuleOptions} [options] - Overrides
 * @returns {HostDeps} fetch, the clock, the binaries and the key cache
 */
export const hostDeps = (ctx, options = {}) => {
  /** @type {FetchLike} */
  const reach =
    options.fetch ??
    (async (url, init) => {
      const policy = await ctx.services?.settings.get('security');
      const transport = guardedFetch(policy?.gitHostAllowList ?? []);
      const response = await transport(url, init);

      return response;
    });
  /** A transaction must not wait for a host: it holds rows, a connection, and
   * on SQLite every other read and write.
   * @type {FetchLike} */
  const fetch = async (url, init) => {
    if (inOpenTransaction()) {
      throw new Error('a Git host was asked inside a store transaction');
    }
    const response = await reach(url, init);

    return response;
  };
  return {
    nodeId: ctx.nodeId,
    fetch,
    now: ctx.clock.now.bind(ctx.clock),
    node: ctx.config?.cluster.nodeName,
    keyCache: createKeyCache(),
    ...(options.git ? { git: options.git } : {}),
    ...(options.gpg ? { gpg: options.gpg } : {}),
    ...(options.sshKeygen ? { sshKeygen: options.sshKeygen } : {}),
    ...(options.gh ? { gh: options.gh } : {}),
    ...(options.glab ? { glab: options.glab } : {}),
    ...(ctx.paths ? { home: ctx.paths.home } : {}),
  };
};
