import { constants } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { entriesOf, isRoot, ownerOf } from '#core/owners.mjs';
import { runCommand } from '#core/process.mjs';
import { CLI_ENTRY, shellQuote } from '#core/shell.mjs';

import {
  AGENT_SOCKET_UNIT,
  AGENT_USER,
  SOCKET_UNIT,
  UNIT_NAME,
} from './constants.mjs';
import { installedUnit, unitPath } from './systemd.mjs';

/** @import { Entry } from '#core/owners.mjs' */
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
 * @param {string} name - A local account
 * @param {NodeJS.ProcessEnv} env - The environment `id` runs in
 * @returns {Promise<number[]>} The ids of its groups, none when unknown
 */
export const groupsOf = async (name, env) => {
  const result = await runCommand('id', ['-G', '--', name], { env });

  return result.code === 0 ? result.stdout.trim().split(' ').map(Number) : [];
};

/**
 * @param {Entry} entry - A folder or link
 * @param {number} uid - Who wants through
 * @param {number[]} groups - Their groups
 * @returns {boolean} Whether its mode lets them pass
 */
const passes = (entry, uid, groups) => {
  const others = groups.includes(entry.gid) ? 0o010 : 0o001;

  return (entry.mode & (entry.uid === uid ? 0o100 : others)) !== 0;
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
  const groups = await groupsOf(name, env);
  const entries = await entriesOf(dirname(home));
  const closed = entries.find(entry => !passes(entry, uid, groups));

  if (closed && uid !== 0) {
    throw invalid(
      `${name} cannot enter ${closed.path}, so its daemon could not use ${home}. Stop it and its jobs (${STOP}), move ${home} to /var/lib/vespiary, run chown -R --from=root ${name}: /var/lib/vespiary, then this again with --home /var/lib/vespiary`
    );
  }
};

/**
 * The folders on the way to these paths that the agent user cannot pass
 * through. Where the mode says so, a try confirms it, since an access list can
 * let the user in.
 *
 * @param {string[]} paths - What jobs have to reach
 * @param {{ uid: number, gid: number, env: NodeJS.ProcessEnv }} agent - The
 * agent user, and the group its jobs run in
 * @returns {Promise<Entry[]>} The closed folders
 */
const closedToAgent = async (paths, { uid, gid, env }) => {
  const own = await groupsOf(AGENT_USER, env);
  const walked = await Promise.all(paths.map(path => entriesOf(path)));
  const byPath = new Map(
    walked
      .flat()
      .filter(
        entry =>
          (entry.mode & constants.S_IFMT) === constants.S_IFDIR &&
          !passes(entry, uid, [gid, ...own])
      )
      .map(entry => [entry.path, entry])
  );
  const closed = [];
  for (const entry of byPath.values()) {
    const tried = await runCommand(
      'setpriv',
      [
        `--reuid=${AGENT_USER}`,
        `--regid=${gid}`,
        '--init-groups',
        '--',
        'test',
        '-x',
        entry.path,
      ],
      { env }
    );
    if (tried.code !== 0) {
      closed.push(entry);
    }
  }

  return closed;
};

/**
 * What lets jobs through: the daemon's group may pass the folders of its user.
 *
 * @param {Entry[]} closed - Folders in the way
 * @param {{ user: string, uid: number, gid: number, home: string }} daemon
 * - The daemon's account, its group and its data directory
 * @returns {string} What to do
 */
const wayThrough = (closed, { user, uid, gid, home }) => {
  const list = closed.map(({ path }) => path);
  if (closed.some(entry => entry.uid !== uid)) {
    return `${AGENT_USER} cannot pass through ${list.join(', ')}, and not all of these are ${user}'s, so every job would fail. Move the data directory (${home}), Node.js and Vespiary to where every user can pass, such as /var/lib/vespiary and /usr/local, then run this again`;
  }

  const regroup = closed
    .filter(entry => entry.gid !== gid)
    .map(({ path }) => shellQuote(path));
  // Not g+x: after chgrp the group would get what the former one could do.
  const fix = [
    ...(regroup.length ? [`chgrp ${user} ${regroup.join(' ')}`] : []),
    `chmod g=x ${list.map(path => shellQuote(path)).join(' ')}`,
  ].join(' && ');

  return `${AGENT_USER} cannot pass through ${list.join(', ')}, so every job would fail. As root: ${fix}, then run this again. The group ${user} still cannot list these folders, but can then open a file there by its name, where the mode of the file allows it`;
};

/**
 * Refuses an install whose jobs could not reach the data directory, Node.js or
 * Vespiary, as with a data directory below a private home. Does nothing until
 * the agent user exists.
 *
 * @param {{ home: string, user: string, nodePath: string, env: NodeJS.ProcessEnv }}
 * options - What is installed, and the environment the commands run in
 * @returns {Promise<void>}
 */
export const assertAgentReaches = async ({ home, user, nodePath, env }) => {
  const agent = await lookupAccount(AGENT_USER, env);
  const daemon = await lookupAccount(user, env);
  const group = await runCommand('getent', ['group', user], { env });
  const gid = Number(group.stdout.split(':')[2]);
  if (!agent || !daemon || group.code !== 0) {
    return;
  }

  const closed = await closedToAgent([dirname(home), nodePath, CLI_ENTRY], {
    uid: agent.uid,
    gid,
    env,
  });

  if (closed.length > 0) {
    throw invalid(wayThrough(closed, { user, uid: daemon.uid, gid, home }));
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
