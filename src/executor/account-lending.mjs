/** @import { Account } from '#services/types.d.ts' */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { accountCredential, accountHome } from '#providers/accounts.mjs';
import { LOGIN_FILE_MAX_BYTES } from '#providers/constants.mjs';
import {
  homeLogins,
  isRenewed,
  loginKey,
  loginLocks,
  parseLogin,
} from '#providers/login-files.mjs';
import { getProvider } from '#providers/registry.mjs';

import {
  FIX_ACCOUNT_DIR,
  ACCOUNT_DIR,
  LOGIN_RENEWED,
  STOP_POLL_MS,
} from './constants.mjs';
import { AccountHoldError, PermanentJobError } from './errors.mjs';
import { claimFolder } from './files.mjs';
import { levelLogins } from './login-copies.mjs';
import { removeTree } from './remove-tree.mjs';
import { openTarget } from './review-account.mjs';
import { parentReview } from './review-export.mjs';
import { bestEffort } from './runtime.mjs';
import { saveState } from './state.mjs';

/** @import { AccountCredential, ProviderAdapter } from '#providers/types.d.ts' */
/** @import { ExecutorRuntime, LentLogin, LoginCopy, TrackedJob } from './types.d.ts' */

/** The account's own login is the daemon's; a job's copy is its group's too. */
const OWN_LOGIN_MODE = 0o600;
const LENT_LOGIN_MODE = 0o660;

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
 * its own holding only the provider's login files. `keepLoginsCurrent` keeps
 * those level with the account's own while the job runs.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ credential: AccountCredential, adapter: ProviderAdapter }} account
 * - The account and its provider
 * @param {boolean} [fix] - Separate provider for the first check repair
 * @returns {Promise<AccountCredential>} The credential, pointing at the job's
 * own home
 */
const lendAccount = async (
  runtime,
  item,
  { credential, adapter },
  fix = false
) => {
  const home = fix
    ? join(runtime.paths.job(item.id).dir, FIX_ACCOUNT_DIR)
    : lentHome(runtime, item.id);
  await bestEffort(
    runtime,
    { what: "clear the job's account home", jobId: item.id },
    () => removeTree(home)
  );
  await mkdir(home, { recursive: true, mode: 0o700 });
  await claimFolder(home, 0o2770);

  /** @type {Required<Omit<LentLogin, 'replaced' | 'renewed'>>} */
  const lent = { accountId: credential.id, files: {}, owners: {} };
  for (const name of adapter.loginFiles) {
    const text = await readTextFile(join(credential.home, name), {
      maxBytes: LOGIN_FILE_MAX_BYTES,
    });
    if (text !== null) {
      await writeFileAtomic(join(home, name), text, { mode: LENT_LOGIN_MODE });
      const file = parseLogin(text, adapter.storedLogin);
      lent.files[name] = loginKey(file);
      lent.owners[name] = file.login?.owner ?? null;
    }
  }

  if (fix) {
    item.state.fixLogin = { ...lent, provider: adapter.id };
  } else {
    item.state.lentLogin = lent;
  }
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
 * @param {string} [fixProvider] - Another provider for the first fix
 * @returns {Promise<AccountCredential | null>} Its credential (isolated: in the
 * job's own home), or null for none
 */
export const selectAccount = async (runtime, item, fixProvider) => {
  const { services } = runtime.ctx;
  const { job } = item.state;
  const account = await pickAccount(runtime, item, fixProvider);
  if (fixProvider) {
    item.state.fixAccountId = account?.id;
  } else {
    item.state.accountLabel = account?.label ?? null;
    item.state.accountKey = account?.secret.fingerprint ?? null;
  }
  if (!account) {
    return null;
  }

  const credential = await accountCredential(
    services.accounts,
    runtime.paths.home,
    account
  );
  const adapter = getProvider(fixProvider ?? job.provider);
  if (!runtime.isolated && !parentReview(job)) {
    if (!fixProvider) {
      item.state.ownLogins = await homeLogins(credential.home, adapter);
    }

    return credential;
  }

  return lendAccount(
    runtime,
    item,
    { credential, adapter },
    Boolean(fixProvider)
  );
};

/**
 * Select an available account with the same hold rules for both turns.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Author
 * @param {string} [fixProvider] - Separate provider
 * @returns {Promise<Account|null>} Available account */
async function pickAccount(runtime, item, fixProvider) {
  const { services } = runtime.ctx;
  const { job } = item.state;
  let account;
  try {
    account = await services.accounts.pick(fixProvider ?? job.provider, {
      pinned: fixProvider ? null : job.accountId,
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

  return account;
}

/**
 * The jobs whose agent runs on this node with a copy of an account's login.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {TrackedJob[]} The jobs
 */
const borrowers = runtime =>
  runtime.tracked
    .values()
    .filter(
      ({ state, pid, finishing, ending }) =>
        (state.lentLogin || state.fixLogin) &&
        state.phase === 'launched' &&
        pid &&
        (!finishing || ending)
    )
    .toArray();

/**
 * Records what leveling did with a job's copy, for the next pass and for a
 * restarted daemon.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ item: TrackedJob, lent: LentLogin, name: string }} job - The job,
 * its loan and the login file
 * @param {LoginCopy} copy - Its copy
 * @returns {Promise<void>}
 */
const recordCopy = async (runtime, { item, lent, name }, copy) => {
  const { key, renewed } = copy.lent;
  const changed = lent.files[name] !== key;
  const noted = lent.renewed?.[name] !== renewed;
  lent.files[name] = key;
  if (noted) {
    lent.renewed = { ...lent.renewed, [name]: renewed };
  }
  if (!copy.event) {
    if (noted) {
      await saveState(runtime.paths, item);
    }
    return;
  }

  if (changed) {
    lent.replaced = copy.event === 'given';
  }
  await saveState(runtime.paths, item);
  runtime.log.info(
    { jobId: item.id, accountId: lent.accountId, file: name },
    copy.event === 'given'
      ? 'gave a job the login its account renewed'
      : 'kept the login a job renewed'
  );
};

/**
 * Holds open the account homes the daemon made for jobs. It deletes one once the
 * agent ended, maybe while logins are leveled, and any job can then put a link
 * at its name.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob[]} items - The jobs
 * @param {string} accountId - Account whose home to hold
 * @param {AsyncDisposableStack} stack - How long the homes stay open
 * @returns {Promise<Map<TrackedJob, string>>} Where to reach each until then,
 * less those that are not the daemon's own directory any more
 */
const holdHomes = async (runtime, items, accountId, stack) => {
  const uid = process.getuid?.();
  const homes = new Map();
  for (const item of items) {
    const path =
      item.state.fixLogin?.accountId === accountId
        ? join(runtime.paths.job(item.id).dir, FIX_ACCOUNT_DIR)
        : lentHome(runtime, item.id);
    const home = await openTarget(path).catch(() => null);
    if (home) {
      stack.use(home.handle);
      if (uid === undefined || home.uid === uid) {
        homes.set(item, home.path);
      }
    }
  }

  return homes;
};

/**
 * Levels the login files of an account with the copies its running jobs hold.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ accountId: string, adapter: ProviderAdapter, ended?: TrackedJob }}
 * account - The account, its provider, and a job whose agent ended, to take a
 * renewed login from
 * @returns {Promise<void>}
 */
const levelAccount = async (runtime, { accountId, adapter, ended }) => {
  const { storedLogin: shape } = adapter;
  if (!shape) {
    return;
  }

  const home = accountHome(runtime.paths.home, accountId);
  /** Keep all copies under the account lock until renewals are recorded. */
  const levelBorrowers = async () => {
    const items = borrowers(runtime)
      .concat(ended ?? [])
      .filter(
        ({ state }) =>
          state.lentLogin?.accountId === accountId ||
          state.fixLogin?.accountId === accountId
      );
    await using stack = new AsyncDisposableStack();
    const homes = await holdHomes(runtime, items, accountId, stack);
    for (const name of adapter.loginFiles) {
      const jobs = items.flatMap(item => {
        const lent =
          item.state.fixLogin?.accountId === accountId
            ? item.state.fixLogin
            : item.state.lentLogin;
        const key = lent?.files[name];
        const dir = homes.get(item);
        if (!lent || !key || !dir) {
          return [];
        }
        /** @type {LoginCopy} */
        const copy = {
          path: join(dir, name),
          mode: LENT_LOGIN_MODE,
          lent: {
            key,
            owner: lent.owners?.[name] ?? null,
            renewed: lent.renewed?.[name],
          },
          ended: item === ended,
        };

        return [{ item, lent, name, copy }];
      });
      if (jobs.length === 0) {
        continue;
      }

      try {
        await levelLogins(
          { path: join(home, name), mode: OWN_LOGIN_MODE },
          jobs.map(job => job.copy),
          { shape, now: runtime.ctx.clock.now() }
        );
      } finally {
        for (const job of jobs) {
          await recordCopy(runtime, job, job.copy);
        }
      }
    }
  };
  await loginLocks.run(home, levelBorrowers);
};

/**
 * One pass over the accounts lent on this node. Renewing a login spends the
 * refresh token of every other copy, so the newest one has to reach them
 * before their CLIs renew too.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const keepLoginsCurrent = async runtime => {
  const lent = new Map(
    borrowers(runtime).flatMap(item =>
      [item.state.lentLogin, item.state.fixLogin].flatMap(login =>
        login ? [[login.accountId, item]] : []
      )
    )
  );
  for (const [accountId, { id, state }] of lent) {
    await bestEffort(
      runtime,
      { what: "keep the account's login current", jobId: id },
      () =>
        levelAccount(runtime, {
          accountId: String(accountId),
          adapter: getProvider(
            state.fixLogin?.accountId === accountId
              ? state.fixLogin.provider
              : state.job.provider
          ),
        })
    );
  }
};

/**
 * The logins a refused job is known to have tried. When its account holds
 * another one by now, the refusal says nothing about the account.
 *
 * @param {TrackedJob} item - The job
 * @returns {Record<string, string> | null} The key of each login, by file: none
 * for a job that got a newer login while it ran, which may have come too late.
 * Null when its account has to take the blame
 */
export const triedLogins = ({ state }) => {
  const { lentLogin, ownLogins = null, job } = state;
  if (lentLogin) {
    return lentLogin.replaced ? {} : lentLogin.files;
  }

  // In the account's own home the job's CLI may have renewed the login itself,
  // and a provider can refuse each new one: only one more run tells.
  return job.error?.startsWith(LOGIN_RENEWED) ? null : ownLogins;
};

/**
 * Keeps the login a job's CLI renewed, once its agent ended: only a complete
 * one that is newer than the account's own. A provider whose login never
 * renews gets none back: Copilot's `config.json` also holds the folders it
 * trusts.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ signedOut: boolean }} ended - Whether the provider refused its
 * login, which then stays where it is
 * @returns {Promise<void>}
 */
const returnOwn = async (runtime, item, { signedOut }) => {
  const { lentLogin, job } = item.state;
  if (!lentLogin) {
    return;
  }

  const { accountId } = lentLogin;
  const home = accountHome(runtime.paths.home, accountId);
  const adapter = getProvider(job.provider);
  if (!signedOut) {
    await levelAccount(runtime, { accountId, adapter, ended: item });
    return;
  }

  await levelAccount(runtime, { accountId, adapter });
  const renewed = await isRenewed(home, adapter, triedLogins(item));
  const others = borrowers(runtime).some(
    ({ state }) => state.lentLogin?.accountId === accountId
  );
  if (!renewed && others) {
    // The job that renewed it first may not have opened its copy yet.
    await delay(2 * STOP_POLL_MS);
    await levelAccount(runtime, { accountId, adapter });
  }
};

/**
 * Returns the logins of the job and of its first fix. One that fails must not
 * cost the other account its login, and still throws: the copies stay then.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ signedOut: boolean }} ended - Whether the provider refused the
 * job's own login
 * @returns {Promise<void>}
 */
export const returnLogin = async (runtime, item, ended) => {
  const { fixLogin } = item.state;
  try {
    if (fixLogin) {
      await levelAccount(runtime, {
        accountId: fixLogin.accountId,
        adapter: getProvider(fixLogin.provider),
        ended: item,
      });
    }
  } finally {
    await returnOwn(runtime, item, ended);
  }
};
