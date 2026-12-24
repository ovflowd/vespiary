import { userInfo } from 'node:os';
import { dirname } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { entriesOf, isRoot, ownerOf } from '#core/owners.mjs';
import { runCommand } from '#core/process.mjs';

import { AGENT_SOCKET_UNIT, SOCKET_UNIT, UNIT_NAME } from './constants.mjs';
import { installedUnit, unitPath } from './systemd.mjs';

/** @import { ServiceOptions, ServiceScope } from './types.d.ts' */

/** Jobs go on when only the daemon stops, and one could put a file of its own
 * in the place of one of root's while `chown` works. */
const STOP = `systemctl stop ${SOCKET_UNIT} ${UNIT_NAME} ${AGENT_SOCKET_UNIT} 'vespiary-agent@*'`;

/**
 * A local account, as the account database has it.
 *
 * @typedef {object} Account
 * @property {string} name - Its name
 * @property {number} uid - Its id
 * @property {string} home - Its home directory
 * @property {string} shell - Its login shell
 */

/**
 * A local account, via getent.
 *
 * @param {string | number} key - Its name or uid
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<Account | null>} The account, or null
 */
export const lookupAccount = async (key, env) => {
  const result = await runCommand('getent', ['passwd', String(key)], { env });
  const [name, , uid, , , home, shell = ''] =
    result.code === 0 ? result.stdout.trim().split(':') : [];

  return name && uid && home ? { name, uid: Number(uid), home, shell } : null;
};

/**
 * The home directory of a local account (for the unit's PATH), via getent.
 *
 * @param {string} user - The account
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<string>} Its home directory
 */
const homeOf = async (user, env) => {
  if (user === userInfo().username) {
    return userInfo().homedir;
  }

  const result = await runCommand('getent', ['passwd', user], { env });
  const home = result.code === 0 ? result.stdout.split(':')[5] : undefined;

  if (!home) {
    throw invalid(`no local user ${user}`);
  }

  return home;
};

/**
 * The error of an install that would leave the daemon running as root.
 *
 * @param {string} why - What leads there
 * @param {string} [user] - The account to name instead
 * @returns {Error} The error to throw
 */
const rootDaemon = (why, user = '<account>') =>
  invalid(
    `${why}: everybody who may use the daemon, its orchestrator and its jobs would have root's rights. Pass --systemd-system --user ${user}. To run it as root all the same, pass --user root`
  );

/**
 * The account of the daemon when root names none: the installed unit's for
 * the same data directory, else that directory's owner.
 *
 * @param {string} home - The data directory
 * @param {{ home?: string, user?: string } | null} unit - The unit installed
 * so far
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<string>} The account's name
 */
const defaultAccount = async (home, unit, env) => {
  const uid = await ownerOf(home);
  let owner = null;

  if (uid !== 0) {
    owner = await lookupAccount(uid, env);
  }

  if (unit?.home === home && unit.user && unit.user !== 'root') {
    return unit.user;
  }

  if (unit?.home === home) {
    throw rootDaemon(
      `the installed ${unitPath('system', env)} runs the daemon as root`,
      owner?.name
    );
  }

  if (!owner) {
    throw rootDaemon(`${home} belongs to no user but root`);
  }

  return owner.name;
};

/**
 * The account a daemon that root installs runs as. Never root unless root is
 * named.
 *
 * @param
 * {{ scope: ServiceScope, user?: string, home: string, env: NodeJS.ProcessEnv, unit: { home?: string, user?: string } | null }}
 * options - The unit's scope, the account asked for, the data directory, the
 * environment, and the unit installed so far
 * @returns {Promise<Account>} The account
 */
export const serviceAccount = async ({ scope, user, home, env, unit }) => {
  if (scope === 'user' && user !== 'root') {
    throw rootDaemon("a user service of root's runs the daemon as root");
  }

  let name = user;

  if (!name) {
    name = await defaultAccount(home, unit, env);
  }

  const account = await lookupAccount(name, env);

  if (!account) {
    throw invalid(`no local user ${name}`);
  }

  if (account.uid === 0 && user !== 'root') {
    throw rootDaemon(`${name} is root`);
  }

  return account;
};

/**
 * Refuses an account that cannot enter a folder above the data directory, such
 * as /root: its daemon would not start. An installed unit that runs so already
 * is left alone, since an access list may let the account in.
 *
 * @param {Account} account - The account
 * @param {string} home - The data directory
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<void>}
 */
export const assertReachable = async ({ name, uid }, home, env) => {
  const result = await runCommand('id', ['-G', '--', name], { env });
  const groups =
    result.code === 0 ? result.stdout.trim().split(' ').map(Number) : [];
  const entries = await entriesOf(dirname(home));
  const closed = entries.find(entry => {
    const others = groups.includes(entry.gid) ? 0o010 : 0o001;
    const right = entry.uid === uid ? 0o100 : others;

    return (entry.mode & right) === 0;
  });

  if (closed && uid !== 0) {
    throw invalid(
      `${name} cannot enter ${closed.path}, so its daemon could not use ${home}. Stop it and its jobs (${STOP}), move ${home} to /var/lib/vespiary, run chown -R --from=root ${name}: /var/lib/vespiary, then this again with --home /var/lib/vespiary`
    );
  }
};

/**
 * The account a system unit runs as, with its home; user units run as the
 * user that manages them. As root, that is never root unless it is named.
 *
 * @param {ServiceOptions} options - The install options
 * @returns {Promise<{ user: string, userHome: string, hints: string[] } | null>}
 * The account, its home and what is left to do for it, or null for a user unit
 */
export const systemAccount = async ({ scope, user, home, env }) => {
  if (isRoot()) {
    const unit = await installedUnit('system', env);
    const account = await serviceAccount({ scope, user, home, env, unit });
    const same = unit?.home === home;
    const wasRoot = same && (unit.user ?? 'root') === 'root';

    if (scope === 'system' && !(same && unit.user === account.name)) {
      await assertReachable(account, home, env);
    }

    return scope === 'system'
      ? {
          user: account.name,
          userHome: account.home,
          hints:
            wasRoot && account.uid !== 0
              ? [
                  `the daemon ran as root until now, so files in ${home} are root's: ${STOP}, chown -R --from=root ${account.name}: ${home}, then start ${SOCKET_UNIT} and ${UNIT_NAME}, and ${AGENT_SOCKET_UNIT} if you have it`,
                ]
              : [],
        }
      : null;
  }

  if (scope !== 'system') {
    return null;
  }

  const account = user ?? userInfo().username;
  const userHome = await homeOf(account, env);

  return { user: account, userHome, hints: [] };
};
