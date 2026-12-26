/** @import { GitGrant } from '#git/types.d.ts' */
/** @import { GitConfigPair } from '../types.d.ts' */

/**
 * Keep CLI credentials out even for grants from older primaries.
 * @param {GitGrant} grant - The job's grant
 * @returns {{ identity: GitConfigPair[] }} The profile identity
 */
export const agentGit = grant => ({ identity: identityConfig(grant) });

/**
 * The identity config agents commit with, when the grant names a profile.
 *
 * @param {GitGrant} grant - The job's grant
 * @returns {GitConfigPair[]} `user.name` and `user.email`, or none
 */
const identityConfig = grant =>
  grant.identity
    ? [
        ['user.name', grant.identity.name],
        ['user.email', grant.identity.email],
      ]
    : [];
