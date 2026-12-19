import { stat } from 'node:fs/promises';

import { runsProviderJobs } from '#services/nodes.mjs';

import { accountHome } from './accounts.mjs';

/** @import { Account } from '#services/types.d.ts' */
/** @import { LoginOptions, LoginStatus } from './types.d.ts' */

/**
 * Whether a directory exists, so a login account set up on another node is
 * not probed here (the CLI would create its home as a side effect).
 *
 * @param {string} path - The directory
 * @returns {Promise<boolean>} True when it is a directory
 */
const isDirectory = async path => {
  try {
    const info = await stat(path);

    return info.isDirectory();
  } catch {
    return false;
  }
};

/**
 * An account's home on this node, or null when it has none here.
 *
 * @param {string} vespiaryHome - VESPIARY_HOME
 * @param {Account} account - A `cli_login` account
 * @returns {Promise<string | null>} The home, if it exists
 */
const localHome = async (vespiaryHome, account) => {
  let home;

  try {
    home = accountHome(vespiaryHome, account.id);
  } catch {
    return null;
  }

  const exists = await isDirectory(home);

  return exists ? home : null;
};

/**
 * The status of an account the provider was found usable with.
 *
 * @param {Account} account - The account
 * @param {number} checked - Login homes probed so far
 * @returns {LoginStatus} Logged in through the account
 */
const viaAccount = (account, checked) => ({
  authenticated: true,
  via: 'account',
  account: { id: account.id, label: account.label },
  checked,
});

/**
 * Whether a provider can sign in on this node: through the CLI's default home
 * or through any enabled account. A stored credential needs a successful
 * run before routing can rely on it. Login accounts
 * are asked the CLI's own status in their home, like `accounts test`, but only
 * when their home exists on this node: logins are per node.
 *
 * @param {LoginOptions} options - The default-home detection, the accounts and
 * how to detect with an account's environment
 * @returns {Promise<LoginStatus>} The login state and where it comes from
 */
export const resolveLogin = async ({
  adapter,
  detected,
  accounts,
  home,
  detectWith,
  selectedOnly,
}) => {
  const own = accounts.filter(
    account => account.provider === adapter.id && account.enabled
  );

  if (!detected.installed) {
    return { authenticated: undefined, via: null, account: null, checked: 0 };
  }

  const stored = own.find(
    account => account.authKind !== 'cli_login' && account.secret.set
  );

  if (stored) {
    return { ...viaAccount(stored, 0), authenticated: undefined };
  }

  if (detected.authenticated === true && !(selectedOnly && own.length)) {
    return { authenticated: true, via: 'default', account: null, checked: 0 };
  }

  // A CLI that does not report its login state cannot tell for an account
  // either, so there is nothing to probe.
  if (detected.authenticated === undefined) {
    if (selectedOnly && own.length === 1 && own[0].authKind === 'cli_login') {
      return { ...viaAccount(own[0], 0), authenticated: undefined };
    }
    return { authenticated: undefined, via: null, account: null, checked: 0 };
  }

  let checked = 0;

  for (const account of own) {
    if (account.authKind !== 'cli_login') {
      continue;
    }

    const loginHome = await localHome(home, account);

    if (!loginHome) {
      continue;
    }

    checked += 1;

    const env = adapter.credentialEnvFor('cli_login', null, loginHome);
    const result = await detectWith(env);

    if (result.authenticated === true) {
      return viaAccount(account, checked);
    }
  }

  return { authenticated: false, via: null, account: null, checked };
};

/**
 * Whether a node needs an enabled provider signed in: it runs the provider's
 * jobs, or it can lead and runs the provider as orchestrator. A primary with
 * capacity 0 whose jobs run on satellites does not, nor a Mac for anything but
 * local models, nor a satellite, which never runs the orchestrator. The API,
 * the dashboard and doctor share this rule.
 *
 * @param {object} node - What the node does
 * @param {string} node.mode - `cluster.mode`
 * @param {number | null} node.capacity - How many jobs it runs at once, or
 * null when unknown (then a login counts as needed)
 * @param {boolean} node.orchestrates - The provider is the enabled
 * orchestrator in the settings
 * @param {string} node.provider - The provider
 * @param {string} [node.platform] - `process.platform`
 * @returns {boolean} True when a missing login here is a problem
 */
export const loginNeeded = ({
  mode,
  capacity,
  orchestrates,
  provider,
  platform = process.platform,
}) =>
  (capacity !== 0 && runsProviderJobs(platform, provider)) ||
  (mode !== 'satellite' && orchestrates);

/**
 * Only a recent successful run can stand in for unknown login status.
 * @param {LoginStatus} login - Node detector
 * @param {Account|undefined} account - Selected credential
 * @param {boolean} verified - Recent run with this credential
 */
export const verifiedLogin = (login, account, verified) => {
  if (!verified || login.authenticated === false) {
    return false;
  }
  if (account?.secret.set) {
    return login.account?.id === account.id;
  }
  return (login.account?.id ?? null) === (account?.id ?? null);
};
