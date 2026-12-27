import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import { which } from '#cli/system.mjs';
import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { EXIT_CANNOT_START } from '#core/constants.mjs';
import {
  invalid,
  isVespiaryError,
  unavailable,
  VespiaryError,
} from '#core/errors.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';
import { parseInput } from '#core/validation.mjs';
import { readLoginOutput } from '#providers/login-output.mjs';
import { startPipeTerminal } from '#providers/login-terminal.mjs';

import {
  CLI_LOGIN_CODE_WAIT_MS,
  CLI_LOGINS_DIR,
  CLI_TOKEN_TIMEOUT_MS,
  GIT_DIR,
} from './constants.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { LoginFlow, LoginTerminal } from '#providers/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { GitAccountRecord, HostDeps } from './types.d.ts' */

/** @typedef {'gh' | 'glab'} GitCli */

/** What a `cli` account keeps in its secret. */
const cliSecretSchema = z.strictObject({
  cli: z.enum(['gh', 'glab']),
  dir: z.string().regex(/^[a-f0-9]{32}$/),
  owner: z.string().optional(),
  refreshedAt: z.number().optional(),
  expiresAt: z.number().optional(),
  failed: z.boolean().optional(),
  accessToken: z.string().min(1),
});

/** @typedef {z.output<typeof cliSecretSchema>} CliSecret */

/** A token as gh and glab print it: printable, no spaces. */
const TOKEN_PATTERN = /^[\x21-\x7e]{8,4096}$/;

/** Polling the CLI for its code while a sign-in starts. */
const CODE_POLL_MS = 100;

/**
 * gh's device sign-in: `--web` without a terminal prints the code and the
 * link instead of opening a browser.
 *
 * @param {string} host - The host
 * @returns {string[]} The arguments
 */
const ghLoginArgs = host => [
  'auth',
  'login',
  '--hostname',
  host,
  '--web',
  '--git-protocol',
  'https',
  '--insecure-storage',
  '--skip-ssh-key',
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
const cliFor = hostType => CLIS[hostType].cli;

/**
 * How the sign-in's output is read: the link on the host, the code after
 * "one-time code", nothing else.
 *
 * @param {'github' | 'gitlab'} hostType - The host type
 * @param {string} host - The host
 * @param {string | null} [apiUrl] - The API, when not the default
 * @returns {LoginFlow} The flow
 */
export const cliLoginFlow = (hostType, host, apiUrl = null) => ({
  method: CLIS[hostType].cli,
  label: `${CLIS[hostType].cli} auth login`,
  args: CLIS[hostType].args(host, apiHostOf(host, apiUrl)),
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

/**
 * Where a sign-in's login lives.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {string} name - The directory's name
 * @returns {string} The directory
 */
export const cliLoginDir = (home, name) =>
  join(home, GIT_DIR, CLI_LOGINS_DIR, name);

/**
 * The environment gh and glab run in: everything they write stays in the
 * sign-in's directory, and the desktop keyring is out of reach, so the daemon
 * user's own logins are neither read nor changed.
 *
 * @param {string} dir - The sign-in's directory
 * @param {NodeJS.ProcessEnv} [env] - The daemon's environment
 * @returns {Record<string, string>} The environment
 */
export const cliEnv = (dir, env = process.env) => ({
  LANG: 'C.UTF-8',
  ...minimalEnv(env),
  HOME: dir,
  XDG_CONFIG_HOME: join(dir, '.config'),
  XDG_CACHE_HOME: join(dir, '.cache'),
  XDG_DATA_HOME: join(dir, '.local', 'share'),
  XDG_STATE_HOME: join(dir, '.local', 'state'),
  XDG_RUNTIME_DIR: dir,
  DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(dir, 'no-bus')}`,
  GIT_CONFIG_GLOBAL: join(dir, '.gitconfig'),
  GH_CONFIG_DIR: join(dir, 'gh'),
  GLAB_CONFIG_DIR: join(dir, 'glab'),
  GH_NO_UPDATE_NOTIFIER: '1',
  GLAB_CHECK_UPDATE: 'false',
  NO_COLOR: '1',
  // Opens nothing on the node: the link goes to the person instead.
  BROWSER: 'true',
});

/**
 * Parses a `cli` account's secret.
 *
 * @param {string} value - The stored JSON
 * @returns {CliSecret} The CLI, its directory and the last token read
 */
export const parseCliSecret = value => {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid('the gh or glab sign-in record is unreadable: sign in again');
  }

  return parseInput(cliSecretSchema, parsed, 'gh or glab sign-in');
};

/**
 * Whether a path exists.
 *
 * @param {string} path - The path
 * @returns {Promise<boolean>} True when it does
 */
export const exists = async path => {
  try {
    await stat(path);

    return true;
  } catch {
    return false;
  }
};

/**
 * Only positive evidence that a login is missing or refused invalidates
 * the shared credential.
 */
export class LoginRefused extends VespiaryError {
  /** @param {string} message - Safe sign-in instructions */
  constructor(message) {
    super('E_INVALID', message);
  }
}

/**
 * Keep spawn and missing-helper errors distinct from an absent token.
 * @param {GitCli} cli - Tool name
 * @param {string} bin - Actual executable
 * @param {NodeJS.ProcessEnv} env - Search path
 * @param {CommandResult} result - Token command
 */
const checkTokenCommand = (cli, bin, env, result) => {
  if (cliMissing(result, bin, env)) {
    throw unavailable(missingCliMessage(cli));
  }
  if (
    result.code === 1 &&
    /^\s*(?:-\s*)?(?:no oauth token found(?: for .+)?|you are not logged (?:into|in to) .+|no token found for .+|the token in .+ is invalid|invalid_grant)[.!]?\s*$/im.test(
      result.stderr.trim()
    )
  ) {
    throw new LoginRefused(
      `${cli} has no token for this sign-in, sign in again`
    );
  }
  if (
    result.code === null ||
    result.code === EXIT_CANNOT_START ||
    result.code === 126
  ) {
    throw unavailable(
      `The ${cli} CLI failed to run. Check its interpreter and helpers on this node.`
    );
  }
};

/**
 * The token glab's git credential helper gives for a host, which refreshes
 * an expired OAuth token first.
 *
 * @param {string} bin - glab
 * @param {string} host - The host
 * @param {Record<string, string>} env - The sign-in's environment
 * @returns {Promise<string>} The token, or '' when glab gave none
 */
const glabToken = async (bin, host, env) => {
  const helper = await runCommand(bin, ['auth', 'git-credential', 'get'], {
    env,
    input: `protocol=https\nhost=${host}\n\n`,
    timeoutMs: CLI_TOKEN_TIMEOUT_MS,
  });
  checkTokenCommand('glab', bin, env, helper);
  const password = /^password=(.+)$/m.exec(helper.stdout)?.[1]?.trim();
  if (helper.code === 0 && password) {
    return password;
  }

  if (helper.code !== 0) {
    throw unavailable('glab has no token available right now, retry later');
  }
  return '';
};

/**
 * The token gh holds for a host. `auth status` goes first: it calls the
 * host, which has gh refresh an expiring token.
 *
 * @param {string} bin - gh
 * @param {string} host - The host
 * @param {Record<string, string>} env - The sign-in's environment
 * @returns {Promise<string>} The token, or '' when gh gave none
 */
const ghToken = async (bin, host, env) => {
  const status = await runCommand(bin, ['auth', 'status', '--hostname', host], {
    env,
    timeoutMs: CLI_TOKEN_TIMEOUT_MS,
  });
  checkTokenCommand('gh', bin, env, status);
  // A silent failure is ambiguous. Ask for the token to distinguish an
  // explicit missing login, but never accept it after a failed status.
  if (status.code !== 0 && status.stderr.trim()) {
    throw unavailable('gh could not check the login, retry later');
  }

  const result = await runCommand(bin, ['auth', 'token', '--hostname', host], {
    env,
    timeoutMs: CLI_TOKEN_TIMEOUT_MS,
  });

  checkTokenCommand('gh', bin, env, result);
  if (status.code !== 0 || result.code !== 0) {
    throw unavailable('gh has no token available right now, retry later');
  }
  return result.stdout.trim();
};

/**
 * The token a sign-in's gh or glab holds now. Nothing the CLI prints goes
 * into an error, since it may hold the token.
 *
 * @param {{ cli: GitCli, host: string, dir: string, bin?: string, env?: NodeJS.ProcessEnv }}
 * input - The CLI, the host, the sign-in's directory, the binary and the
 * daemon's environment
 * @returns {Promise<string>} The token
 */
export const readCliToken = async ({ cli, host, dir, bin, env }) => {
  const cliEnvironment = cliEnv(dir, env);
  const read = cli === 'gh' ? ghToken : glabToken;
  const token = await read(bin ?? cli, host, cliEnvironment);
  if (token && !TOKEN_PATTERN.test(token)) {
    throw unavailable(`${cli} returned an unreadable token, retry later`);
  }
  if (!token) {
    throw new LoginRefused(
      `${cli} has no token for ${host} in this sign-in: sign the account in again`
    );
  }

  return token;
};

/**
 * A new, private directory for a sign-in.
 *
 * @param {string} home - VESPIARY_HOME
 * @returns {Promise<{ name: string, dir: string }>} Its name and path
 */
const makeCliLoginDir = async home => {
  const name = randomBytes(16).toString('hex');
  const dir = cliLoginDir(home, name);
  await mkdir(join(home, GIT_DIR, CLI_LOGINS_DIR), {
    recursive: true,
    mode: 0o700,
  });
  await mkdir(dir, { mode: 0o700 });

  return { name, dir };
};

/**
 * Removes a sign-in's directory and the login in it.
 *
 * @param {string} dir - The directory
 * @returns {Promise<void>}
 */
export const removeCliLoginDir = async dir => {
  await rm(dir, { recursive: true, force: true });
};

/**
 * The name of the sign-in directory a `cli` account's record names.
 *
 * @param {Pick<Services, 'secrets'>} services - The secrets
 * @param {GitAccountRecord & { secretRef: string }} account - A `cli` account
 * @returns {Promise<string>} The name
 */
const recordedLoginName = async (services, account) => {
  const value = await services.secrets.resolve(account.secretRef);

  return parseCliSecret(String(value)).dir;
};

/**
 * Whether an account is a `cli` account with a record.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {account is GitAccountRecord & { secretRef: string }} True when
 * it is
 */
const isCliAccount = account =>
  account.method === 'cli' && Boolean(account.secretRef);

/**
 * The name of the sign-in directory a `cli` account uses.
 *
 * @param {Pick<Services, 'secrets'>} services - The secrets
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<string | null>} The name, or null for another kind of
 * account or an unreadable record
 */
export const cliLoginName = async (services, account) => {
  if (!isCliAccount(account)) {
    return null;
  }

  try {
    const name = await recordedLoginName(services, account);

    return name;
  } catch {
    return null;
  }
};

/**
 * Removes the sign-in directories no account uses, such as those of
 * sign-ins that never finished or of removed accounts. While any `cli`
 * account's record cannot be read, such as with the wrong master key, it
 * removes none, since that account may use any of them.
 *
 * @param {Pick<Services, 'git' | 'secrets'>} services - The accounts
 * @param {string} home - VESPIARY_HOME
 * @returns {Promise<string[]>} The names removed
 */
export const sweepCliLogins = async (services, home) => {
  const root = join(home, GIT_DIR, CLI_LOGINS_DIR);
  let names;
  try {
    names = await readdir(root);
  } catch {
    return [];
  }

  const accounts = await services.git.listAccounts();
  const used = new Set();
  for (const account of accounts.filter(isCliAccount)) {
    try {
      const name = await recordedLoginName(services, account);
      used.add(name);
    } catch {
      return [];
    }
  }

  const unused = names.filter(name => !used.has(name));
  for (const name of unused) {
    await removeCliLoginDir(join(root, name));
  }

  return unused;
};

/**
 * @typedef {object} CliRun
 * @property {string} [command] - Resolved executable
 * @property {GitCli} cli - gh or glab
 * @property {string} name - The sign-in directory's name
 * @property {string} dir - The directory
 * @property {LoginFlow} flow - How its output is read
 * @property {LoginTerminal} terminal - The running CLI
 * @property {Promise<unknown>} [checking] - The poll reading it now
 * @property {{id:string,dir:string}} [expected] - Login generation when sign-in started
 * @property {boolean} [stored] - Whether an account now uses its login
 */

/**
 * Has glab sign in with an OAuth application's client id, which a
 * self-managed GitLab without glab's own application needs.
 *
 * @param {string} bin - glab
 * @param {string} host - The host
 * @param {string} clientId - The application's client id
 * @param {string} dir - The sign-in's directory
 * @returns {Promise<void>}
 */
const setGlabClientId = async (bin, host, clientId, dir) => {
  const env = cliEnv(dir);
  const result = await runCommand(
    bin,
    ['config', 'set', 'client_id', clientId, '--global', '--host', host],
    { env, timeoutMs: CLI_TOKEN_TIMEOUT_MS }
  );
  if (cliMissing(result, bin, env)) {
    throw unavailable(missingCliMessage('glab'));
  }
  if (result.code === null) {
    throw unavailable(
      'cannot start glab: install it first (vespiary install tools glab)'
    );
  }

  if (result.code !== 0) {
    throw unavailable(
      `glab could not take the client id (exit code ${result.code})`
    );
  }
};

/**
 * Starts gh or glab's device sign-in in a new directory and waits for the
 * link and the code it shows.
 *
 * @param {HostDeps} host - The home and the binaries
 * @param {{ host: string, hostType: 'github' | 'gitlab', apiUrl?: string | null, clientId?: string | null }}
 * input - The host, its API and, for glab, an OAuth application's client id
 * @param {{ waitMs?: number }} [options] - How long to wait for the code
 * @returns {Promise<{ run: CliRun, url: string, userCode: string }>} The
 * running CLI, the link and the code
 */
export const startCliLogin = async (host, input, options = {}) => {
  if (!host.home) {
    throw unavailable('this node keeps no gh or glab sign-ins');
  }

  const cli = cliFor(input.hostType);
  if (cli === 'gh' && input.clientId) {
    throw invalid('gh signs in with its own app: leave the client id out');
  }

  if (input.clientId?.startsWith('-')) {
    throw invalid('a glab client id cannot start with a dash');
  }

  const found = await which(host[cli] ?? cli, process.env);
  if (!found) {
    throw unavailable(
      `${missingCliMessage(cli, host.node)}. Run vespiary install tools ${cli}`
    );
  }
  const flow = cliLoginFlow(input.hostType, input.host, input.apiUrl);
  const { name, dir } = await makeCliLoginDir(host.home);
  /** @type {LoginTerminal} */
  let terminal;
  try {
    if (input.clientId) {
      await setGlabClientId(
        host.glab ?? 'glab',
        input.host,
        input.clientId,
        dir
      );
    }

    terminal = await startPipeTerminal({
      name: `vespiary-git-login-${name}`,
      command: host[cli] ?? cli,
      args: flow.args,
      env: cliEnv(dir),
      cwd: dir,
      tty: false,
    });
  } catch (error) {
    await removeCliLoginDir(dir);
    if (isVespiaryError(error)) {
      throw error;
    }

    throw unavailable(`cannot start ${cli}: install it first`);
  }

  const run = { command: found, cli, name, dir, flow, terminal };
  const shown = await waitForCode(
    run,
    options.waitMs ?? CLI_LOGIN_CODE_WAIT_MS
  );

  return { run, ...shown };
};

/**
 * Waits for the link and the code a starting gh or glab shows, and removes
 * its directory when it shows none.
 *
 * @param {CliRun} run - The running CLI
 * @param {number} waitMs - How long it may take
 * @returns {Promise<{ url: string, userCode: string }>} The link and the
 * code
 */
const waitForCode = async ({ cli, command, dir, flow, terminal }, waitMs) => {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const raw = await terminal.read();
    const output = readLoginOutput(flow, raw);
    if (output.url && output.userCode) {
      return { url: output.url, userCode: output.userCode };
    }

    const exit = await terminal.exit();
    if (exit) {
      await removeCliLoginDir(dir);
      if (cliMissing(exit, command ?? cli)) {
        throw unavailable(missingCliMessage(cli));
      }
      throw unavailable(
        exit.code === null
          ? `cannot start ${cli}: install it first (vespiary install tools ${cli})`
          : `${cli} exited with code ${exit.code} before showing a code`
      );
    }

    await sleep(CODE_POLL_MS);
  }

  await terminal.stop();
  await removeCliLoginDir(dir);
  throw unavailable(`${cli} showed no sign-in code in time`);
};
