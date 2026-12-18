import { accountSecret, httpsToken, parseOauthSecret } from './credentials.mjs';
import { whoami } from './hosts.mjs';
import { findGithubLogin, findSigningKey } from './key-listing.mjs';
import { gpgFingerprints, keyTools, sshKeyBody } from './keys.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   GitAccount,
 *   GitAccountRecord,
 *   GitCheck,
 *   GitProfileRecord,
 *   HostDeps,
 *   KeyListing,
 * } from './types.d.ts'
 */
/** @import { KeyLookup, NoAnswer } from './key-listing.mjs' */

/**
 * @typedef {object} KeyCheckDeps
 * @property {Pick<Services, 'git' | 'secrets'>} services - Accounts and
 * their secrets
 * @property {HostDeps} host - fetch, the clock, binaries and the key cache
 */

/**
 * Where a profile's key is looked up: a host, and the user when the profile,
 * its email or its account names one, else the account to ask who it is.
 *
 * @typedef {object} KeySource
 * @property {Pick<GitAccount, 'host' | 'hostType' | 'apiUrl'>} host - The
 * host
 * @property {string | null} login - The user, or null to ask the account
 * @property {string | null} githubId - The GitHub user id a noreply email
 * names, which says who the user is now
 * @property {'github-user' | 'email' | 'account'} from - Who named the user
 * @property {GitAccountRecord | null} account - The account
 */

/** How a check that cannot run starts. */
const OPTIONAL =
  "can't check the key (optional: commits are signed either way)";

/** What to fix when the host has no such user, by who named them. */
const NO_USER_FIX = Object.freeze({
  'github-user': "set the profile's GitHub user to an existing one",
  email: 'the noreply email names no current user: was the user renamed?',
  account: "set the account's username to an existing user",
});

/** github.com, where a profile with a GitHub user and no account is checked. */
const GITHUB_COM = /** @type {const} */ ({
  host: 'github.com',
  hostType: 'github',
  apiUrl: null,
});

/**
 * A github.com noreply address: `<id>+<login>@`, which GitHub attributes by
 * the id, so it holds through a rename, or `<login>@`, the form of accounts
 * made before July 2017, attributed by the login.
 */
const NOREPLY =
  /^(?:(\d+)\+)?([A-Za-z0-9][A-Za-z0-9-]{0,38})@users\.noreply\.github\.com$/i;

/**
 * The GitHub user a noreply email belongs to.
 *
 * @param {string} email - The commit email
 * @returns {{ id: string | null, login: string } | null} Its id (null in the
 * old form) and login, or null for any other email
 */
export const noreplyOf = email => {
  const match = NOREPLY.exec(email);

  return match ? { id: match[1] ?? null, login: String(match[2]) } : null;
};

/**
 * The account a profile's key is looked up with: its own, else the default
 * of its first host that has one.
 *
 * @param {Pick<Services, 'git'>} services - The accounts
 * @param {GitProfileRecord} profile - The profile
 * @returns {Promise<GitAccountRecord | null>} The account
 */
const profileAccount = async (services, profile) => {
  if (profile.accountId) {
    return services.git.getAccount(profile.accountId);
  }

  for (const host of profile.hosts) {
    const account = await services.git.defaultAccount(host);
    if (account) {
      return account;
    }
  }

  return null;
};

/**
 * What a check that cannot run says: that it is optional, and what lets it
 * run.
 *
 * @param {GitProfileRecord} profile - The profile
 * @param {GitAccountRecord | null} account - Its account on a host with an
 * API, when it has one
 * @returns {string} The detail
 */
const uncheckable = (profile, account) => {
  const set = `vespiary git profiles set ${profile.name}`;
  const githubUser = `set the GitHub user who holds the key (${set} --github-user <login>)`;
  if (!account) {
    return `${OPTIONAL}: the profile has no GitHub user and no account on a host Vespiary can ask. To check it, ${githubUser}, or an account to check it with (${set} --account <account>)`;
  }

  if (account.method === 'github-app') {
    return `${OPTIONAL}: account ${account.label} is a GitHub App, not a user, so it cannot say whose key this is. To check it, ${githubUser}`;
  }

  const username = `its username to the user who holds the key (vespiary git accounts set ${account.label} --username <user>)`;

  return account.hostType === 'github'
    ? `${OPTIONAL}: account ${account.label} names no user. To check it, ${githubUser}, or set ${username}`
    : `${OPTIONAL}: account ${account.label} names no user. To check it, set ${username}`;
};

/**
 * What the check says of a GitHub user it leaves aside: a profile whose
 * account is on another host has its key checked there.
 *
 * @param {GitProfileRecord} profile - The profile
 * @param {GitAccountRecord | null} account - Its account, if any
 * @returns {string} The sentence, or nothing
 */
const unusedGithubUser = (profile, account) =>
  profile.githubUser && account && account.hostType !== 'github'
    ? `. The GitHub user ${profile.githubUser} is not used: the key is checked on ${account.host}, the host of account ${account.label}`
    : '';

/**
 * The GitHub user a profile names, by its GitHub user or its noreply email,
 * on its GitHub account's host or else github.com.
 *
 * @param {GitProfileRecord} profile - The profile
 * @param {GitAccountRecord | null} account - Its account on a GitHub host,
 * if any
 * @returns {KeySource | null} The source, or null when it names none
 */
const githubSource = (profile, account) => {
  const host = account ?? GITHUB_COM;
  if (profile.githubUser) {
    return {
      host,
      login: profile.githubUser,
      githubId: null,
      from: 'github-user',
      account,
    };
  }

  const noreply =
    host.host === 'github.com' ? noreplyOf(profile.userEmail) : null;

  return noreply
    ? {
        host,
        login: noreply.login,
        githubId: noreply.id,
        from: 'email',
        account,
      }
    : null;
};

/**
 * Where a profile's key can be looked up, without asking a host: the GitHub
 * user the profile names, else the user of its account. A string says why
 * there is none.
 *
 * @param {Pick<Services, 'git'>} services - The accounts
 * @param {GitProfileRecord} profile - The profile
 * @returns {Promise<KeySource | string>} The source, or why there is none
 */
export const keySource = async (services, profile) => {
  const account = await profileAccount(services, profile);
  const known = account && account.hostType !== 'generic' ? account : null;
  const github =
    !known || known.hostType === 'github' ? githubSource(profile, known) : null;
  if (github) {
    return github;
  }

  if (
    known?.method === 'token' ||
    known?.method === 'oauth' ||
    known?.method === 'cli'
  ) {
    return {
      host: known,
      login: null,
      githubId: null,
      from: 'account',
      account: known,
    };
  }

  if (known?.method === 'ssh' && known.username) {
    return {
      host: known,
      login: known.username,
      githubId: null,
      from: 'account',
      account: known,
    };
  }

  return `${uncheckable(profile, known)}${unusedGithubUser(profile, known)}`;
};

/**
 * The token an account asks its host who it is with.
 *
 * @param {KeyCheckDeps} deps - Services and host access
 * @param {GitAccountRecord} account - A `token`, `oauth` or `cli` account
 * @returns {Promise<string>} The token
 */
const bearerToken = async (deps, account) => {
  if (account.method === 'cli') {
    const { token } = await httpsToken(deps, account);

    return token;
  }

  const secret = await accountSecret(deps.services, account);

  return account.method === 'oauth'
    ? parseOauthSecret(secret).accessToken
    : secret;
};

/**
 * Who signs for a profile on its host: the login a noreply email's id has
 * now, the user the profile names, or who its account's token is.
 *
 * @param {KeyCheckDeps} deps - Services and host access
 * @param {KeySource} source - Where the key is looked up
 * @returns {Promise<{ login: string, userId: string | null } | NoAnswer>}
 * The user, or why GitHub did not say who has the id
 */
const signerOf = async (deps, source) => {
  if (source.githubId) {
    const named = await findGithubLogin(
      deps.host,
      source.host,
      source.githubId
    );

    return named.state === 'found'
      ? { login: named.login, userId: null }
      : named;
  }

  if (source.login !== null) {
    return { login: source.login, userId: null };
  }

  const account = /** @type {GitAccountRecord} */ (source.account);
  const token = await bearerToken(deps, account);
  const user = await whoami(deps.host, account, token);

  return { login: user.login, userId: user.userId };
};

/**
 * Whether a listing has the profile's key: the SSH key's body, or the
 * OpenPGP key by its fingerprint or a key id it ends with.
 *
 * @param {KeyCheckDeps} deps - The key binaries
 * @param {GitProfileRecord} profile - The profile
 * @returns {(keys: KeyListing) => Promise<boolean>} The test
 */
const holdsKey = (deps, profile) => async keys => {
  if (profile.signing !== 'gpg') {
    const mine = sshKeyBody(profile.publicKey ?? '');

    return keys.ssh.some(key => sshKeyBody(key) === mine);
  }

  const keyId = (profile.keyId ?? '').toUpperCase();
  let ids = keys.gpgKeyIds;
  if (keys.gpgArmored.length > 0) {
    ids = await gpgFingerprints(keyTools(deps.host), keys.gpgArmored);
  }

  return ids.some(id => id && (keyId === id || keyId.endsWith(id)));
};

/**
 * Who signs for a profile, and whether the host lists the key for them.
 *
 * @param {KeyCheckDeps} deps - Services and host access
 * @param {GitProfileRecord} profile - The profile
 * @param {KeySource} source - Where the key is looked up
 * @returns {Promise<{ login: string, lookup: KeyLookup }>} The user (the one
 * the source names when GitHub did not say who has the id) and the lookup
 */
const lookUp = async (deps, profile, source) => {
  const user = await signerOf(deps, source);
  if ('state' in user) {
    return { login: source.login ?? '', lookup: user };
  }

  const lookup = await findSigningKey(
    deps.host,
    {
      host: source.host,
      login: user.login,
      userId: user.userId,
      kind: profile.signing === 'gpg' ? 'gpg' : 'ssh',
    },
    holdsKey(deps, profile)
  );

  return { login: user.login, lookup };
};

/**
 * Where a GitHub user registers a key of a kind, for the message.
 *
 * @param {string} host - The host
 * @param {GitProfileRecord} profile - The profile
 * @returns {string} The page, or nothing off github.com
 */
const addKeyPage = (host, profile) => {
  if (host !== 'github.com') {
    return '';
  }

  return profile.signing === 'gpg'
    ? ' (https://github.com/settings/gpg/new)'
    : ' (https://github.com/settings/ssh/new, as a Signing Key)';
};

/**
 * The check a lookup comes to.
 *
 * @param {GitProfileRecord} profile - The profile
 * @param {{ login: string, source: KeySource, now: number }} owner - Whose
 * keys were read, where they were named, and when
 * @param {KeyLookup} lookup - What the host said
 * @returns {GitCheck} The verdict
 */
const verdict = (profile, { login, source, now }, lookup) => {
  const { host } = source.host;
  const where = `${host} user ${login}`;
  if (lookup.state === 'found') {
    return {
      status: 'ok',
      at: now,
      login,
      detail:
        source.from === 'email'
          ? `verified: ${where} lists the key, and ${profile.userEmail} is their noreply address`
          : `verified: ${where} lists the key; ${profile.userEmail} must be a verified email of theirs`,
    };
  }

  if (lookup.state === 'missing') {
    const what = profile.signing === 'gpg' ? 'GPG key' : 'SSH signing key';

    return {
      status: 'fail',
      at: now,
      login,
      detail: `key not on that account: ${where} lists no such ${what}. Add the public key there${addKeyPage(host, profile)}`,
    };
  }

  if (lookup.state === 'no-user') {
    return {
      status: 'fail',
      at: now,
      detail: source.githubId
        ? `${host} has no user with the id ${source.githubId} that ${profile.userEmail} names: check the email`
        : `${host} has no user ${login}: ${NO_USER_FIX[source.from]}`,
    };
  }

  if (lookup.state === 'refused') {
    return {
      status: 'info',
      at: now,
      login,
      detail: `${OPTIONAL}: ${host} shows nothing of user ${login} without signing in (${lookup.detail}), and the check sends no token`,
    };
  }

  const until = new Date(lookup.until).toISOString().slice(0, 16);

  return {
    status: 'warn',
    at: now,
    login,
    detail: `can't check now: ${host} refuses requests without a token until ${until.replace('T', ' ')} UTC (its rate limit). Check again then`,
  };
};

/**
 * What a verdict adds: that a noreply email's id is another login's now, and
 * a GitHub user the check left aside.
 *
 * @param {GitProfileRecord} profile - The profile
 * @param {KeySource} source - Where the key was looked up
 * @param {string} login - The user whose keys were read
 * @returns {string} The sentences, or nothing
 */
const notes = (profile, source, login) => {
  const named = source.login ?? '';
  const renamed =
    source.githubId && login.toLowerCase() !== named.toLowerCase()
      ? `. The id ${source.githubId} in the noreply email is user ${login} now, not ${named}: a rename, or a mistyped id`
      : '';

  return `${renamed}${unusedGithubUser(profile, source.account)}`;
};

/**
 * Whether a profile's signing key is registered on the host user that signs
 * for it, so commits show as verified: from the host's public listing,
 * without a token. Hosts also need the commit email to be a verified email
 * of that user, which only a noreply address shows publicly.
 *
 * @param {KeyCheckDeps} deps - Services and host access
 * @param {GitProfileRecord} profile - The profile
 * @returns {Promise<GitCheck>} The verdict
 */
export const keyRegistered = async (deps, profile) => {
  const now = deps.host.now();
  const source = await keySource(deps.services, profile);
  if (typeof source === 'string') {
    return { status: 'info', at: now, detail: source };
  }

  const { login, lookup } = await lookUp(deps, profile, source);
  const check = verdict(profile, { login, source, now }, lookup);
  const note = notes(profile, source, login);

  return note ? { ...check, detail: `${check.detail}${note}` } : check;
};
