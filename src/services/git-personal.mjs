import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';

import { readAccount } from './git-account-check.mjs';
import { getAccount, listAccounts, removeAccount } from './git-accounts.mjs';
import {
  addressesOfPeople,
  assertAddressFree,
  confirmedAddress,
  confirms,
  isTaken,
  reachOf,
  sameAddress,
} from './git-addresses.mjs';
import { forgetGitLinksOf, gitLinks } from './git-links.mjs';
import {
  createProfile,
  getProfile,
  listProfiles,
  removeProfile,
} from './git-profiles.mjs';
import { changed, email } from './git-records.mjs';
import { getValue, setValue } from './kv.mjs';
import { lockPeople } from './people-checks.mjs';
import { createSecretsService } from './secrets.mjs';

/** @import { GitAccountRecord, GitProfileRecord } from '#git/types.d.ts' */
/** @import { AccountDeps } from './git-accounts.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

/** @typedef {AccountDeps & { personId: string }} PersonDeps */
/** @typedef {{ profile: GitProfileRecord, onlyOn: string | null, confirmed: boolean }} OwnName */
/** @typedef {{ at: number, passkey: string, by: string | null, accounts?: boolean, links?: boolean }} Disconnected - Without `accounts` or `links`, from a version that only removed accounts */
/** @typedef {{ given: number, lost?: Disconnected }} PasskeyNote - When somebody else last gave a person a passkey, and the last one that cost them accounts or links */
/** @typedef {{ accounts: number, logins: string[] }} GitGone - How many accounts went, and the directories of their logins, which their node still has to remove */

/** Who `vespiary` on the server is, where a person would be named. */
export const SERVER = 'cli';

const PASSKEY_GIVEN = 'git.passkey-given';

/** For how long the person is told what a passkey took. */
export const LOST_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** A name to commit as: `POST /auth/profile/git/profiles`. */
export const nameInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email,
  account: z.string().min(1).max(100),
});

/**
 * Lists everybody's accounts, for what looks after their logins on this
 * node. Whatever picks or shows accounts asks for Vespiary's or a person's.
 *
 * @param {AccountDeps} deps - The store
 * @returns {Promise<GitAccountRecord[]>} The accounts
 */
export const listAllAccounts = async deps => {
  const rows = await deps.store.all('SELECT * FROM git_accounts ORDER BY id');

  return Promise.all(rows.map(row => readAccount(deps, row)));
};

/**
 * The order a person's default is picked in: the one they chose, else the
 * first one.
 *
 * @param {Pick<GitAccountRecord, 'id' | 'createdAt' | 'personDefault'>} a - One
 * @param {Pick<GitAccountRecord, 'id' | 'createdAt' | 'personDefault'>} b - Another
 * @returns {number} Their order
 */
const byDefault = (a, b) =>
  Number(b.personDefault) - Number(a.personDefault) ||
  a.createdAt - b.createdAt ||
  a.id.localeCompare(b.id);

/**
 * A person's accounts, each host's default first.
 *
 * @param {PersonDeps} deps - Whose
 * @returns {Promise<GitAccountRecord[]>} The accounts
 */
export const ownAccounts = async deps => {
  const accounts = await listAccounts(deps);

  return accounts.toSorted(byDefault);
};

/**
 * The names a person commits as, the default first, with where each counts
 * and whether the address is still theirs: its host confirms it, or they typed
 * it and no host confirmed it for somebody else. The others are last: no job
 * uses them.
 *
 * @param {PersonDeps} deps - Whose
 * @returns {Promise<OwnName[]>} The names
 */
export const ownNames = async deps => {
  const accounts = await listAccounts(deps);
  const profiles = await listProfiles(deps);
  const everybody = await addressesOfPeople(deps, deps.personId);
  const confirmed = everybody.filter(other => !other.typed);

  const names = profiles.toSorted(byDefault).flatMap(profile => {
    const account = accounts.find(item => item.id === profile.accountId);

    return account
      ? [
          {
            profile,
            onlyOn: reachOf(account.host),
            confirmed:
              confirms(account, profile.userEmail) &&
              (account.hostType !== 'generic' ||
                !isTaken(confirmed, profile.userEmail, account.host)),
          },
        ]
      : [];
  });

  return names.toSorted((a, b) => Number(b.confirmed) - Number(a.confirmed));
};

/**
 * Which of a person's accounts their jobs use on a host.
 *
 * @param {GitAccountRecord[]} accounts - Theirs, as `ownAccounts` orders them
 * @param {string} host - The host
 * @returns {GitAccountRecord | null} The account, if any
 */
export const accountFor = (accounts, host) =>
  accounts.find(account => account.host === host) ?? null;

/**
 * Which of a person's names their jobs commit as: one that counts on that host
 * only, else one that counts everywhere.
 *
 * @param {OwnName[]} names - Theirs, as `ownNames` orders them
 * @param {string | null} host - The repository's host, if known
 * @returns {OwnName | null} The name, if any
 */
export const nameFor = (names, host) => {
  const usable = names.filter(name => name.confirmed);

  return (
    usable.find(({ onlyOn }) => onlyOn !== null && onlyOn === host) ??
    usable.find(({ onlyOn }) => onlyOn === null) ??
    null
  );
};

/**
 * The account a person's jobs would use on a host.
 *
 * @param {PersonDeps} deps - Whose
 * @param {string} host - The host
 * @returns {Promise<GitAccountRecord | null>} The account, if any
 */
export const ownDefaultAccount = async (deps, host) => {
  const accounts = await ownAccounts(deps);

  return accountFor(accounts, host);
};

/**
 * The name a person's jobs would commit as on a host.
 *
 * @param {PersonDeps} deps - Whose
 * @param {string | null} host - The repository's host, if known
 * @returns {Promise<{ profile: GitProfileRecord, from: 'host-default' | 'default' } | null>}
 * The profile and why it applies
 */
export const ownDefaultProfile = async (deps, host) => {
  const names = await ownNames(deps);
  const found = nameFor(names, host);

  return (
    found && {
      profile: found.profile,
      from: found.onlyOn ? 'host-default' : 'default',
    }
  );
};

/**
 * Whether a person has a name in use with an address already that counts where
 * an account's would.
 *
 * @param {OwnName[]} names - Theirs
 * @param {string} address - The address
 * @param {Pick<GitAccountRecord, 'host'>} account - The account
 * @returns {boolean} True when they do
 */
const isNamed = (names, address, { host }) =>
  names.some(
    ({ profile, onlyOn, confirmed }) =>
      confirmed &&
      [null, reachOf(host)].includes(onlyOn) &&
      sameAddress(profile.userEmail, address)
  );

/**
 * Adds a name a person commits as, with an address one of their hosts
 * confirmed. On a plain Git host nobody can be asked, so it is typed.
 *
 * @param {PersonDeps} deps - Whose
 * @param {z.input<typeof nameInput>} input - The name, the address and the
 * account it is from
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const addName = (deps, input) => {
  const data = parseInput(nameInput, input, 'name to commit as');

  return deps.tx.run(async () => {
    await lockPeople(deps);
    const account = await getAccount(deps, data.account, { idOnly: true });
    const accounts = await listAccounts(deps);
    const address = confirmedAddress(account, data.email);
    await assertAddressFree(deps, address, { account, accounts });
    const names = await ownNames(deps);

    if (isNamed(names, address, account)) {
      throw conflict(`you already commit as ${address}`);
    }

    return createProfile(deps, {
      // Nobody reads it, and one address can be there for several hosts.
      name: newId(ID_PREFIX.gitProfile),
      userName: data.name,
      userEmail: address,
      accountId: account.id,
    });
  });
};

/**
 * Makes an account the one a person's jobs use on its host, or a name the one
 * they commit as where it counts.
 *
 * @param {PersonDeps} deps - Whose
 * @param {'account' | 'profile'} kind - Which of the two
 * @param {string} id - Its id
 * @returns {Promise<void>}
 */
export const makeDefault = (deps, kind, id) =>
  deps.tx.run(async () => {
    /** @type {string[]} */
    let others;

    if (kind === 'account') {
      const { host } = await getAccount(deps, id, { idOnly: true });
      const accounts = await listAccounts(deps);
      others = accounts.filter(item => item.host === host).map(item => item.id);
    } else {
      await getProfile(deps, id);
      const names = await ownNames(deps);
      const reach = names.find(name => name.profile.id === id)?.onlyOn;
      others = names
        .filter(name => name.onlyOn === reach)
        .map(name => name.profile.id);
    }

    for (const other of others) {
      await deps.store.run(
        `UPDATE git_${kind}s SET person_default = ? WHERE id = ?`,
        [other === id ? 1 : 0, other]
      );
    }

    await changed(deps, kind, id);
  });

/**
 * The directory of an account's gh or glab login, which its node still has to
 * remove.
 *
 * @param {PersonDeps} deps - The secrets
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<string[]>} Its name, or nothing
 */
const loginOf = async (deps, account) => {
  if (account.method !== 'cli') {
    return [];
  }

  try {
    const secret = await deps.secretsService.resolve(account.secretRef);
    const { dir } = JSON.parse(String(secret));

    return /^[a-f0-9]{32}$/.test(dir) ? [dir] : [];
  } catch {
    // The next start removes a login that no account can be read to use.
    return [];
  }
};

/**
 * Removes a person's account with its credential. A name in use goes on with
 * another account of theirs that confirms its address for the same place, unless
 * it is there already. Any other goes too: it could take over from the name the
 * person uses there.
 *
 * @param {PersonDeps} deps - Whose
 * @param {string} id - The account's id
 * @returns {Promise<{ account: GitAccountRecord, logins: string[] }>} What was
 * removed, and the directories of its login
 */
export const disconnect = (deps, id) =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const account = await getAccount(deps, id, { idOnly: true });
    const logins = await loginOf(deps, account);
    const accounts = await listAccounts(deps);
    const reach = reachOf(account.host);
    const others = accounts.filter(
      item =>
        item.id !== id &&
        item.hostType !== 'generic' &&
        reachOf(item.host) === reach
    );
    const names = await ownNames(deps);
    const kept = names.filter(
      name => name.profile.accountId !== id && name.onlyOn === reach
    );

    for (const { profile, confirmed } of names.filter(
      name => name.profile.accountId === id
    )) {
      const next =
        confirmed &&
        others.find(
          item =>
            confirms(item, profile.userEmail) &&
            !isNamed(kept, profile.userEmail, item)
        );

      if (next) {
        await deps.store.run(
          'UPDATE git_profiles SET account_id = ? WHERE id = ?',
          [next.id, profile.id]
        );
      } else {
        await removeProfile(deps, profile.id);
      }
    }

    await removeAccount(deps, id, { idOnly: true });

    return { account, logins };
  });

/**
 * Removes everything of Git a person stored or linked, inside the caller's
 * transaction.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} personId - Whose
 * @returns {Promise<GitGone>} What went
 */
export const forgetGitOf = async (deps, personId) => {
  const own = { ...deps, personId, secretsService: createSecretsService(deps) };
  const accounts = await listAccounts(own);
  /** @type {string[]} */
  const logins = [];

  for (const { id } of accounts) {
    const removed = await disconnect(own, id);
    logins.push(...removed.logins);
  }

  // A name can have lost its account to an older version.
  const names = await listProfiles(own);

  for (const { id } of names) {
    await removeProfile(own, id);
  }

  await forgetGitLinksOf(deps, personId);

  return { accounts: accounts.length, logins };
};

/**
 * Removes what people stored who are gone. A cluster member of an older
 * version removes a person without it.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @returns {Promise<string[]>} The directories of the logins that went
 */
export const forgetRemoved = deps =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const gone = await deps.store.all(
      `SELECT person_id FROM git_accounts WHERE person_id IS NOT NULL AND person_id NOT IN (SELECT id FROM people)
       UNION SELECT person_id FROM git_links WHERE person_id NOT IN (SELECT id FROM people)`
    );
    /** @type {string[]} */
    const logins = [];

    for (const row of gone) {
      const removed = await forgetGitOf(deps, row.person_id);
      logins.push(...removed.logins);
    }

    return logins;
  });

/**
 * The loss a person is told of: what just went, with what an earlier passkey
 * took while they are still told of that one.
 *
 * @param {Disconnected | undefined} earlier - The loss before this one
 * @param {Required<Disconnected>} now - This one
 * @returns {Disconnected} Both
 */
const toldLoss = (earlier, now) => {
  const recent =
    earlier && now.at - earlier.at <= LOST_SHOWN_MS ? earlier : undefined;

  return {
    ...now,
    accounts: now.accounts || Boolean(recent && recent.accounts !== false),
    links: now.links || Boolean(recent?.links),
  };
};

/**
 * What a passkey somebody else put on a person's page does, inside the
 * transaction that puts it there. Its holder can sign in as the person, so
 * what the person stored for Git is deleted and they are told. Their own
 * second device costs them nothing.
 *
 * @param {ServiceDeps} deps - The store, clock and master key
 * @param {{ personId: string, by: string | null | undefined, passkey: string }}
 * added - Whose page, who put it there (a person, or the command on the
 * server) if that is known, and the passkey's name
 * @returns {Promise<GitGone>} What went
 */
export const guardNewPasskey = async (deps, { personId, by, passkey }) => {
  if (by === personId || by === SERVER) {
    return { accounts: 0, logins: [] };
  }

  const linked = await gitLinks({ ...deps, personId });
  const gone = await forgetGitOf(deps, personId);
  const now = deps.clock.now();
  /** @type {PasskeyNote | undefined} */
  const earlier = await getValue(deps, PASSKEY_GIVEN, personId);
  let lost = earlier?.lost;

  if (gone.accounts > 0 || linked.length > 0) {
    const row = await deps.store.get('SELECT name FROM people WHERE id = ?', [
      by ?? '',
    ]);
    lost = toldLoss(lost, {
      at: now,
      passkey,
      by: row?.name ?? null,
      accounts: gone.accounts > 0,
      links: linked.length > 0,
    });
  }

  /** @type {PasskeyNote} */
  const note = { given: now, ...(lost && { lost }) };
  await setValue(deps, {
    namespace: PASSKEY_GIVEN,
    key: personId,
    value: note,
  });

  return gone;
};

/**
 * When a passkey last cost a person what they stored for Git.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - The person
 * @returns {Promise<Disconnected | undefined>} Which passkey, and who added it
 */
export const disconnectedBy = async (deps, personId) => {
  /** @type {PasskeyNote | undefined} */
  const note = await getValue(deps, PASSKEY_GIVEN, personId);

  return note?.lost;
};

/**
 * When somebody else last gave a person a passkey, to compare it once an
 * account is about to be stored.
 *
 * @param {PersonDeps} deps - Whose
 * @returns {Promise<number | null>} The time, if ever
 */
export const passkeyGiven = async deps => {
  /** @type {PasskeyNote | undefined} */
  const note = await getValue(deps, PASSKEY_GIVEN, deps.personId);

  return note?.given ?? null;
};

/**
 * Refuses to store an account if somebody else gave its person a passkey since
 * they began to connect it: `guardNewPasskey` could not delete it yet. Call it
 * first inside the transaction that stores it.
 *
 * @param {PersonDeps} deps - Whose
 * @param {number | null | undefined} before - What `passkeyGiven` said then
 * @returns {Promise<void>}
 */
export const assertPasskeysSame = async (deps, before) => {
  await lockPeople(deps);
  const now = await passkeyGiven(deps);

  if (now !== (before ?? null)) {
    throw conflict(
      'somebody gave you a passkey meanwhile, which can sign in as you: look at your passkeys, then connect the account again'
    );
  }
};
