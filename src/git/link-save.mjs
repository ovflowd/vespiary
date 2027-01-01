import { invalid } from '#core/errors.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { DeviceOwner } from './device.mjs' */
/** @import { Whoami } from './hosts.mjs' */

/** @typedef {Pick<Services, 'git' | 'kv' | 'audit'>} LinkServices */
/** @typedef {{ host: string, hostType: 'github' | 'gitlab' | 'gitea', server: string, user: Pick<Whoami, 'login' | 'userId'> }} SignedInAs */

/**
 * Links the person who signed in at a host to the account the host named. Like
 * an account of theirs, it is not stored once somebody else gave them a passkey
 * since they began.
 *
 * @param {LinkServices} services - People's Git and the audit log
 * @param {DeviceOwner & { personId: string }} owner - Whose sign-in it was
 * @param {SignedInAs} signedIn - The host, the API address that answered and
 * its answer
 * @returns {Promise<string>} The link's id
 */
export const saveLink = (services, owner, { host, hostType, server, user }) => {
  const { login, userId: accountId } = user;

  if (!accountId) {
    throw invalid(`${host} did not say which number your account has`);
  }

  return services.kv.transaction(async () => {
    const git = services.git.of(owner.personId);
    await git.assertPasskeysSame(owner.given);
    const link = await git.addGitLink({
      host,
      hostType,
      accountId,
      login,
      server,
    });
    await services.audit.record({
      actor: owner.actor,
      actorPersonId: owner.personId,
      via: 'web',
      action: 'git.link.add',
      target: link.id,
      data: { host, login, accountId },
    });

    return link.id;
  });
};
