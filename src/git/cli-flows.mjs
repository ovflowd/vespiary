/** @import { LoginFlow } from '#providers/types.d.ts' */
/** @import { GitCli } from './cli-login.mjs' */

/**
 * gh's device sign-in: `--web` without a terminal prints the code and the
 * link instead of opening a browser.
 *
 * @param {string} host - The host
 * @param {string | null} _apiHost - Not needed by gh
 * @param {boolean} emails - Whether to ask for the user's addresses too
 * @returns {string[]} The arguments
 */
const ghLoginArgs = (host, _apiHost, emails) => [
  'auth',
  'login',
  '--hostname',
  host,
  '--web',
  '--git-protocol',
  'https',
  '--insecure-storage',
  '--skip-ssh-key',
  ...(emails ? ['--scopes', 'user:email'] : []),
];

/**
 * glab's device sign-in (GitLab 17.9 or later).
 *
 * @param {string} host - The host
 * @param {string | null} apiHost - The API's host, when not the host
 * @returns {string[]} The arguments
 */
const glabLoginArgs = (host, apiHost) => [
  'auth',
  'login',
  '--hostname',
  host,
  ...(apiHost ? ['--api-host', apiHost] : []),
  '--device',
  '--git-protocol',
  'https',
  '--insecure-storage',
];

/**
 * The host (and port) of an account's API, when it is not the host itself.
 *
 * @param {string} host - The host
 * @param {string | null | undefined} apiUrl - The API, when not the default
 * @returns {string | null} The API's host, or null
 */
const apiHostOf = (host, apiUrl) => {
  const apiHost = apiUrl ? URL.parse(apiUrl)?.host : null;

  return apiHost && apiHost !== host ? apiHost : null;
};

/**
 * Each host type's CLI and its device sign-in. Credentials go to the
 * config file, never the desktop keyring, which the sign-in cannot reach.
 */
const CLIS = Object.freeze({
  github: { cli: /** @type {GitCli} */ ('gh'), args: ghLoginArgs },
  gitlab: { cli: /** @type {GitCli} */ ('glab'), args: glabLoginArgs },
});

/**
 * The CLI that signs in on a host type.
 *
 * @param {'github' | 'gitlab'} hostType - The host type
 * @returns {GitCli} gh or glab
 */
export const cliFor = hostType => CLIS[hostType].cli;

/**
 * How the sign-in's output is read: the link on the host, the code after
 * "one-time code", nothing else.
 *
 * @param {'github' | 'gitlab'} hostType - The host type
 * @param {string} host - The host
 * @param {string | null} [apiUrl] - The API, when not the default
 * @param {boolean} [emails] - Whether to ask for the user's addresses too
 * @returns {LoginFlow} The flow
 */
export const cliLoginFlow = (
  hostType,
  host,
  apiUrl = null,
  emails = false
) => ({
  method: CLIS[hostType].cli,
  label: `${CLIS[hostType].cli} auth login`,
  args: CLIS[hostType].args(host, apiHostOf(host, apiUrl), emails),
  kind: 'device',
  authKind: 'cli_login',
  tty: false,
  urlHosts: [new URL(`https://${host}`).host],
  exactHost: true,
  userCodeAfter: /one-time code/i,
  userCode: /\b[A-Z0-9]{4,12}(?:-[A-Z0-9]{4,12})?\b/,
  success: /Authentication complete|Logged in/i,
  failures: [],
});
