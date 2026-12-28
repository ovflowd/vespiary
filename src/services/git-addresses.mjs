import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { KNOWN_HOSTS } from '#git/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { may } from './permissions.mjs';

/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { ServiceDeps, Services, SettingsEntry } from './types.d.ts' */

/** @typedef {{ email: string, host: string, typed: boolean, personId:string, name:string }} PersonAddress */

/** GitHub's private address, with the number of its user or, older, without. */
const PRIVATE = /^(?:(\d+)\+)?([^@]+)@users\.noreply\.github\.com$/;

/**
 * Whom an address stands for, to compare it with others. GitHub gives a
 * commit to the user whose number is in the address, whatever follows it.
 *
 * @param {string} email - The address
 * @returns {string} Its key
 */
const addressKey = email => {
  const address = email.trim().toLowerCase();
  const number = PRIVATE.exec(address)?.[1];

  return number ? `${number}+@github` : address;
};

/**
 * Whether two addresses are the same person's.
 *
 * @param {string} one - An address
 * @param {string} other - Another one
 * @returns {boolean} True when they are
 */
export const sameAddress = (one, other) =>
  addressKey(one) === addressKey(other);

/**
 * Whether a confirmed address is, or covers, another one: who has GitHub's
 * private address with their number has the older one with their login too.
 *
 * @param {string} confirmed - An address a host confirmed
 * @param {string} email - The other address
 * @returns {boolean} True when it does
 */
export const covers = (confirmed, email) => {
  const login = PRIVATE.exec(confirmed.toLowerCase())?.[2];

  return (
    sameAddress(confirmed, email) ||
    (login !== undefined &&
      sameAddress(`${login}@users.noreply.github.com`, email))
  );
};

/**
 * Where the addresses of an account count: everywhere if github.com or
 * gitlab.com confirmed them, else on its own host only, since whoever runs
 * that one can confirm any address.
 *
 * @param {string} host - The account's host
 * @returns {string | null} The only host, or null for everywhere
 */
export const reachOf = host => (Object.hasOwn(KNOWN_HOSTS, host) ? null : host);

/**
 * Whether commits may carry an address because of an account. Nobody can be
 * asked on a plain Git host, so there any address will do.
 *
 * @param {Pick<GitAccountRecord, 'hostType' | 'emails'>} account - The account
 * @param {string} email - The address
 * @returns {boolean} True when they may
 */
export const confirms = ({ hostType, emails = [] }, email) =>
  hostType === 'generic' || emails.some(item => sameAddress(item, email));

/**
 * An address as a host confirmed it to an account.
 *
 * @param {GitAccountRecord} account - The account
 * @param {string} email - The address as typed or picked
 * @returns {string} The address to commit with
 */
export const confirmedAddress = (account, email) => {
  if (!confirms(account, email)) {
    throw invalid(
      `${account.host} has not confirmed this address for ${account.label}`
    );
  }

  return account.emails?.find(item => sameAddress(item, email)) ?? email;
};

/**
 * The addresses of people here: those their hosts confirmed and those they
 * typed for a plain Git host.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | null | undefined} except - A person whose own do not count
 * @returns {Promise<PersonAddress[]>} Each with its account's host
 */
export const addressesOfPeople = async ({ store }, except) => {
  const rows = await store.all(
    `SELECT a.person_id, people.name, a.host, a.host_type, a.emails, p.user_email FROM git_accounts a
     LEFT JOIN people ON people.id = a.person_id
     LEFT JOIN git_profiles p ON p.account_id = a.id
     WHERE a.person_id IS NOT NULL AND a.person_id <> ?`,
    [except ?? '']
  );

  return rows.flatMap(row =>
    row.host_type === 'generic'
      ? [
          {
            personId: row.person_id,
            name: row.name,
            email: row.user_email ?? '',
            host: row.host,
            typed: true,
          },
        ]
      : fromJson(row.emails, []).map((/** @type {string} */ email) => ({
          personId: row.person_id,
          name: row.name,
          email,
          host: row.host,
          typed: false,
        }))
  );
};

/**
 * Whether an address is one of somebody else's on a host. One that counts on
 * another host only is not: it proves nothing elsewhere.
 *
 * @param {PersonAddress[]} others - Other people's
 * @param {string} email - The address
 * @param {string} host - Where it is to count
 * @returns {boolean} True when it is
 */
export const isTaken = (others, email, host) =>
  others.some(
    other =>
      covers(other.email, email) &&
      (reachOf(other.host) === null || other.host === host)
  );

/**
 * Refuses a person an address of somebody else here. One that was only typed
 * does not stop whom a host confirmed it: whoever typed it first could lock its
 * owner out.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} email - The address
 * @param {{ account: GitAccountRecord, accounts: GitAccountRecord[] }} own
 * - The person's account it is for, and all of theirs
 * @returns {Promise<void>}
 */
export const assertAddressFree = async (deps, email, { account, accounts }) => {
  const everybody = await addressesOfPeople(deps, account.personId);
  const isTheirs = accounts.some(
    item =>
      item.hostType !== 'generic' &&
      [null, account.host].includes(reachOf(item.host)) &&
      confirms(item, email)
  );
  const others = isTheirs ? everybody.filter(item => !item.typed) : everybody;

  if (isTaken(others, email, account.host)) {
    throw conflict('this address belongs to somebody else here');
  }
};

/**
 * Refuses one of Vespiary's commit profiles an address of a person, but from
 * that person: whoever edits those profiles could let every job commit as
 * them.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} email - The address
 * @param {string | null} [by] - The person who asks, in their own session
 * @returns {Promise<void>}
 */
export const assertNotPersonal = async (deps, email, by) => {
  const others = await addressesOfPeople(deps, by);

  if (others.some(other => !other.typed && covers(other.email, email))) {
    throw conflict(
      'this address belongs to somebody who connected a Git account here: only they can use it for Vespiary, signed in to the dashboard'
    );
  }
};

/**
 * Projects without a commit profile commit as `executor.gitUser`, so it takes
 * a person's address only from them, as a profile does.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ current: SettingsEntry, value: any }} change - Proposed section
 * @param {string | null} [by] - The person who writes, in their own session
 * @returns {Promise<void>}
 */
export const assertGitUser = async (deps, { current, value }, by) => {
  if (current.section !== 'executor') {
    return;
  }
  const { email } = value.gitUser;
  const before = /** @type {any} */ (current.value).gitUser.email;
  if (email && !(before && sameAddress(before, email))) {
    await assertNotPersonal(deps, email, by);
  }
};

/**
 * Whether anybody else here can start work or talk to the orchestrator. Jobs
 * are not walled off from each other, so whoever connects an account is told.
 *
 * @param {Pick<Services, 'people'|'settings'|'runners'>} services - The people and requests
 * @param {string} personId - Who asks
 * @returns {Promise<boolean>} True when somebody can
 */
export const othersMayWork = async (services, personId) => {
  const people = await services.people.list();

  const settings = await services.settings.get('runners');
  const { tainted } = await services.runners.exposure(
    settings.approval.windowMin * MINUTE_MS
  );
  return (
    tainted ||
    people.some(
      person =>
        person.id !== personId &&
        /** @type {const} */ (['ask', 'request', 'queue']).some(action =>
          may(person, action)
        )
    )
  );
};
