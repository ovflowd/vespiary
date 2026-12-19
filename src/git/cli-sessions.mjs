import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import {
  cliLoginDir,
  cliLoginName,
  readCliToken,
  removeCliLoginDir,
  startCliLogin,
} from './cli-login.mjs';
import { cliExpiry } from './cli-tokens.mjs';

/** @import { Logger } from 'pino' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { CliRun } from './cli-login.mjs' */
/** @import { DeviceStart } from './device.mjs' */
/** @import { GitAccountRecord, HostDeps } from './types.d.ts' */

/**
 * @typedef {object} CliSessionDeps
 * @property {Pick<Services, 'git' | 'secrets'>} services - Accounts and
 * their secrets
 * @property {HostDeps} host - The home and the binaries
 */

/**
 * The account of a label, if there is one.
 *
 * @param {Pick<Services, 'git'>} services - The accounts
 * @param {DeviceStart} input - The sign-in and label
 * @returns {Promise<GitAccountRecord | undefined>} The account
 */
export const accountNamed = async (services, input) => {
  const accounts = await services.git.listAccounts();
  const existing = accounts.find(account => account.label === input.label);

  if (
    existing &&
    (existing.host !== input.host ||
      existing.hostType !== input.hostType ||
      existing.apiUrl !== (input.apiUrl ?? null) ||
      (existing.method === 'oauth' &&
        input.method !== 'cli' &&
        existing.clientId !== input.clientId))
  ) {
    throw conflict(
      `git account ${input.label} belongs to another host or app; pick another label`
    );
  }

  return existing;
};

/**
 * Starts gh or glab's sign-in for a label that is new or already a `cli`
 * account.
 *
 * @param {CliSessionDeps} deps - The accounts, the home and the binaries
 * @param {DeviceStart} input - The host and account
 * @param {number} [waitMs] - How long the CLI may take to show its code
 * @returns {ReturnType<typeof startCliLogin>} The running CLI, the link and
 * the code
 */
export const openCliLogin = async (deps, input, waitMs) => {
  const existing = await accountNamed(deps.services, input);
  if (existing && existing.method !== 'cli') {
    throw conflict(
      `git account ${input.label} is not a gh or glab sign-in; pick another label`
    );
  }

  let dir;
  if (existing) {
    dir = await cliLoginName(deps.services, existing);
  }
  if (existing && !dir) {
    throw conflict('cannot verify the current login generation');
  }
  const shown = await startCliLogin(deps.host, input, { waitMs });

  if (existing && dir) {
    shown.run.expected = { id: existing.id, dir };
  }
  return shown;
};

/**
 * Check the generation before verifying the new sign-in's own token.
 *
 * @param {CliSessionDeps['services']} services - Accounts and secrets
 * @param {DeviceStart} input - Sign-in destination
 * @param {CliRun} run - Pending login
 * @returns {Promise<void>}
 */
const checkGeneration = async (services, input, run) => {
  const existing = await accountNamed(services, input);
  if (existing?.id !== run.expected?.id) {
    throw conflict('the git login changed during sign-in');
  }

  if (existing && existing.method !== 'cli') {
    throw conflict('the git login changed during sign-in');
  }
  if (existing) {
    const dir = await cliLoginName(services, existing);
    if (dir !== run.expected?.dir) {
      throw conflict('the git login changed during sign-in');
    }
  }
};

/**
 * Stores what gh or glab signed in as a `cli` account: a new one, or the
 * one of that label signed in again, whose old login is removed.
 *
 * @param {CliSessionDeps} deps - The accounts and the home
 * @param {DeviceStart} input - The account
 * @param {CliRun} run - The CLI that signed in
 * @param {{token:string,wanted:()=>boolean,claim:()=>boolean}} verification - Token and session guard
 * @returns {Promise<string|null>} The account id or cancellation
 */
const storeCliLogin = async (
  { services, host },
  input,
  run,
  { token, wanted, claim }
) => {
  await checkGeneration(services, input, run);
  if (!wanted()) {
    return null;
  }
  const apiUrl = input.apiUrl ?? null;
  const expiresAt = await cliExpiry(host, { ...input, apiUrl }, token);
  const secret = JSON.stringify({
    owner: host.nodeId ?? 'local',
    refreshedAt: host.now(),
    expiresAt,
    cli: run.cli,
    dir: run.name,
    accessToken: token,
  });
  if (!claim()) {
    return null;
  }
  if (run.expected) {
    const old = run.expected.dir;
    const updated = await services.git.updateAccount(
      run.expected.id,
      {
        secret,
        apiUrl,
        expiresAt,
      },
      run.expected.dir
    );
    run.stored = true;
    if (host.home && old !== run.name) {
      await removeCliLoginDir(cliLoginDir(host.home, old));
    }

    return updated.id;
  }

  const created = await services.git.createAccount({
    label: input.label,
    host: input.host,
    hostType: input.hostType,
    apiUrl,
    method: 'cli',
    expiresAt,
    secret,
    isDefault: input.isDefault ?? false,
  });
  run.stored = true;

  return created.id;
};

/**
 * @typedef {{ state: 'waiting' } | { state: 'failed', detail: string } | { state: 'done', accountId: string }} CliOutcome
 */

/**
 * Where a gh or glab sign-in is: still waiting, failed, or done once the
 * CLI exited well and the token it holds is stored as the account. Nothing
 * is stored once `wanted` says the sign-in ended, such as by a cancel.
 *
 * @param {CliSessionDeps} deps - The accounts, the home and the binaries
 * @param {DeviceStart} input - The account
 * @param {CliRun} run - Its CLI
 * @param {{wanted:()=>boolean,claim:()=>boolean}} guard - Check the session and claim the write
 * @returns {Promise<CliOutcome>} The outcome
 */
export const checkCliLogin = async (deps, input, run, guard) => {
  // A poll asked for while the timer's runs would store the account twice.
  if (run.checking) {
    return { state: 'waiting' };
  }

  const pending = settleCliLogin(deps, input, run, guard);
  run.checking = pending;
  try {
    const outcome = await pending;

    return outcome;
  } finally {
    run.checking = undefined;
  }
};

/**
 * One look at a gh or glab sign-in, for `checkCliLogin`.
 *
 * @param {CliSessionDeps} deps - The accounts, the home and the binaries
 * @param {DeviceStart} input - The account
 * @param {CliRun} run - Its CLI
 * @param {{wanted:()=>boolean,claim:()=>boolean}} guard - Check the session and claim the write
 * @returns {Promise<CliOutcome>} The outcome
 */
const settleCliLogin = async (deps, input, run, guard) => {
  const exit = await run.terminal.exit();
  if (!exit) {
    return { state: 'waiting' };
  }

  if (exit.code !== 0) {
    return {
      state: 'failed',
      detail: cliMissing(exit, run.command ?? deps.host[run.cli] ?? run.cli)
        ? missingCliMessage(run.cli, deps.host.node)
        : `${run.cli} exited with code ${exit.code ?? 'none'} before the sign-in finished`,
    };
  }

  let token;
  try {
    token = await readCliToken({
      cli: run.cli,
      host: input.host,
      dir: run.dir,
      bin: deps.host[run.cli],
    });
    const accountId = await storeCliLogin(deps, input, run, {
      token,
      ...guard,
    });
    if (!accountId) {
      return { state: 'waiting' };
    }

    return { state: 'done', accountId };
  } catch (error) {
    return {
      state: 'failed',
      detail: scrubText(/** @type {Error} */ (error).message, 300, token),
    };
  }
};

/**
 * Stops a sign-in's gh or glab, and removes its login unless an account
 * now uses it. A check under way finishes first, since it may store the
 * account.
 *
 * @param {Pick<Logger, 'warn'>} log - Where failures go
 * @param {CliRun} run - The CLI
 * @param {{ keep: boolean }} options - Whether an account uses the login
 * @returns {Promise<void>}
 */
export const releaseCli = async (log, run, { keep }) => {
  try {
    await run.checking;
    await run.terminal.stop();
    if (!keep && !run.stored) {
      await removeCliLoginDir(run.dir);
    }
  } catch (error) {
    log.warn(
      { err: scrubText(String(error)) },
      'could not clean up a git sign-in'
    );
  }
};
