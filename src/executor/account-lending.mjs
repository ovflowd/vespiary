import { hash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { readTextFile, writeFileAtomic } from '#core/fs.mjs';
import { accountCredential, accountHome } from '#providers/accounts.mjs';
import { getProvider } from '#providers/registry.mjs';

import { ACCOUNT_DIR, LOGIN_FILE_MAX_BYTES } from './constants.mjs';
import { AccountHoldError, PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { parentReview } from './review-export.mjs';
import { bestEffort } from './runtime.mjs';
import { saveState } from './state.mjs';

/** @import { AccountCredential } from '#providers/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * Whether a text is a JSON object: what a provider's login file must still be
 * before it is kept.
 *
 * @param {string} text - The file's text
 * @returns {boolean} True for a JSON object
 */
const isJsonObject = text => {
  try {
    const value = JSON.parse(text);

    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
};

/**
 * Where an isolated job's own account home is.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} jobId - The job
 * @returns {string} The directory
 */
const lentHome = (runtime, jobId) =>
  join(runtime.paths.job(jobId).dir, ACCOUNT_DIR);

/**
 * Isolated, an agent never gets the account's own home: the orchestrator, the
 * account tester and CLI logins run there as the daemon, so a hook or MCP
 * server an agent planted would run as the daemon too. The job gets a home of
 * its own holding only the provider's login files; `returnLogin` copies back
 * the ones its CLI refreshed.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ credential: AccountCredential, loginFiles: string[] }} account
 * - The account and its provider's login files
 * @returns {Promise<AccountCredential>} The credential, pointing at the job's
 * own home
 */
const lendAccount = async (runtime, item, { credential, loginFiles }) => {
  const home = lentHome(runtime, item.id);
  await bestEffort(
    runtime,
    { what: "clear the job's account home", jobId: item.id },
    () => rm(home, { recursive: true, force: true })
  );
  await mkdir(home, { recursive: true, mode: 0o700 });
  const owned = await chmodNoFollow(home, 0o2770);
  if (!owned) {
    throw conflict(`${home} is not a directory of the daemon's`);
  }

  /** @type {Record<string, string>} */
  const lent = {};
  for (const name of loginFiles) {
    const text = await readTextFile(join(credential.home, name), {
      maxBytes: LOGIN_FILE_MAX_BYTES,
    });
    if (text !== null) {
      await writeFileAtomic(join(home, name), text, { mode: 0o660 });
      lent[name] = hash('sha256', text);
    }
  }

  item.state.lentLogin = { accountId: credential.id, files: lent };
  await saveState(runtime.paths, item);

  return { ...credential, home };
};

/** Account holds that waiting does not end. */
const LASTING_HOLD = / is disabled$| is unavailable for /;

/**
 * Picks the account a job runs with, honouring the job's pinned account and the
 * cooldown after a rate limit.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<AccountCredential | null>} Its credential (isolated: in the
 * job's own home), or null for none
 */
export const selectAccount = async (runtime, item) => {
  const { services } = runtime.ctx;
  const { job } = item.state;
  let account;
  try {
    account = await services.accounts.pick(job.provider, {
      pinned: job.accountId,
      availableOnly: true,
      accountFailover: job.metadata.accountFailover === true,
      preferSubscription:
        job.kind === 'review' && job.createdBy === 'review-autopilot',
      cooldownMs: runtime.timings.accountCooldownMs,
    });
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }
    const { code, message } = error;
    // A pinned account that is disabled or belongs to another provider stays so
    // on a retry. A limit or cooldown that began after the lease does not.
    if (
      code === 'E_INVALID' ||
      (code === 'E_CONFLICT' && LASTING_HOLD.test(message))
    ) {
      throw new PermanentJobError(message, { cause: error });
    }

    throw code === 'E_CONFLICT'
      ? new AccountHoldError(message, { cause: error })
      : error;
  }

  if (!account) {
    return null;
  }

  const credential = await accountCredential(
    services.accounts,
    runtime.paths.home,
    account
  );
  if (!runtime.isolated && !parentReview(job)) {
    return credential;
  }

  const { loginFiles } = getProvider(job.provider);

  return lendAccount(runtime, item, { credential, loginFiles });
};

/**
 * The login files a job's CLI rewrote (a refreshed token) go back to the
 * account's own home, if they still parse: they are data to the CLIs that read
 * them, never configuration. A provider whose login never refreshes gets none
 * back: Copilot's `config.json` also holds the folders it trusts.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
export const returnLogin = async (runtime, item) => {
  const lent = item.state.lentLogin;
  if (!lent || getProvider(item.state.job.provider).refreshesLogin === false) {
    return;
  }

  const home = lentHome(runtime, item.id);
  for (const [name, before] of Object.entries(lent.files)) {
    const text = await readTextFile(join(home, name), {
      maxBytes: LOGIN_FILE_MAX_BYTES,
    });
    if (
      text === null ||
      hash('sha256', text) === before ||
      !isJsonObject(text)
    ) {
      continue;
    }

    await writeFileAtomic(
      join(accountHome(runtime.paths.home, lent.accountId), name),
      text,
      { mode: 0o600 }
    );
    runtime.log.info(
      { jobId: item.id, accountId: lent.accountId, file: name },
      'kept the login a job refreshed'
    );
  }
};
