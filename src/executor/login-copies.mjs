/**
 * A CLI that renews its login spends the refresh token every other copy of it
 * holds. These rules keep the copies of one login level: the account's own file
 * gets the newest complete login, and its copies get that.
 */
import { hash } from 'node:crypto';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { LOGIN_FILE_MAX_BYTES } from '#providers/constants.mjs';
import { loginKey, readLogin } from '#providers/login-files.mjs';

/** @import { LoginFile, StoredLogin, StoredLoginShape } from '#providers/types.d.ts' */
/** @import { LoginCopy } from './types.d.ts' */

/**
 * @param {LoginCopy} copy - One copy of the login
 * @param {StoredLoginShape} shape - What its CLI keeps there
 * @returns {Promise<LoginFile | null>} What it holds. Null while a running job
 * has it closed to this user, or something there that can't be opened: the
 * other copies go on
 */
const readCopy = async (copy, shape) => {
  try {
    const file = await readLogin(copy.path, shape, { planted: true });

    return file;
  } catch (error) {
    if (copy.ended) {
      throw error;
    }

    return null;
  }
};

/**
 * A job an older daemon started has the hash of the whole file recorded.
 *
 * @param {LoginCopy} copy - The copy
 * @param {LoginFile[]} files - What it and the account's own file hold
 */
const adoptKey = ({ lent }, files) => {
  const same = files.find(
    ({ text, login }) => login && lent.key === hash('sha256', text)
  );
  lent.key = same?.login?.key ?? lent.key;
};

/**
 * @param {StoredLogin} login - One login
 * @param {StoredLogin | null} other - Another
 * @returns {boolean} Whether their times prove the first the newer one
 */
const isNewer = ({ time }, other) =>
  time !== null && time > (other?.time ?? Infinity);

/**
 * Whether two owners can be the same: a file does not always name one.
 *
 * @param {string | null | undefined} owner - One owner
 * @param {string | null | undefined} other - Another
 * @returns {boolean} False when both are known and differ
 */
const sameOwner = (owner, other) => !owner || !other || owner === other;

/**
 * Whether a copy's login should become the account's own. An account without a
 * login takes only one a job renewed: any other may be the refused login the
 * account's CLI has just cleared.
 *
 * @param {LoginFile} own - The account's own file
 * @param {LoginFile} file - What the copy holds
 * @param {{ lent: LoginCopy['lent'], latest: number }} given - What the copy
 * was given, and the latest time to believe
 * @returns {boolean} True to take it
 */
const isBetter = (own, { login }, { lent, latest }) => {
  if (
    !login ||
    !own.data ||
    login.key === own.login?.key ||
    (login.time ?? 0) > latest ||
    (lent.owner && login.owner !== lent.owner) ||
    !sameOwner(own.login?.owner, login.owner)
  ) {
    return false;
  }

  if (!own.login) {
    return login.key !== lent.key || login.key === lent.renewed;
  }

  return (
    isNewer(login, own.login) ||
    (own.login.key === lent.key && !isNewer(own.login, login))
  );
};

/**
 * The account's own file with a copy's login in it, and nothing else of the
 * copy.
 *
 * @param {LoginFile} own - The account's own file
 * @param {LoginFile} file - What the copy holds
 * @param {StoredLoginShape} shape - What their CLI keeps there
 * @returns {LoginFile | null} The file to write, or null when it does not fit
 */
const withLogin = ({ data: own }, { login }, shape) => {
  const data = own && login && shape.merge(own, login);
  const text = JSON.stringify(data);

  return data && Buffer.byteLength(text) <= LOGIN_FILE_MAX_BYTES
    ? { text, data, login: shape.read(data) }
    : null;
};

/**
 * Whether a copy should get the account's own login: one it was not given yet.
 *
 * @param {LoginFile} own - The account's own file
 * @param {LoginFile} file - What the copy holds
 * @param {LoginCopy['lent']} lent - What the copy was given
 * @returns {boolean} True to replace it
 */
const isOutdated = ({ login: own }, { login }, lent) =>
  own !== null &&
  own.key !== login?.key &&
  own.key !== lent.key &&
  sameOwner(own.owner, lent.owner) &&
  !(login && isNewer(login, own));

/**
 * Notes on each copy whether a job renewed the login it holds. Another CLI that
 * still had the old one can clear the account's file later. A login that is
 * cleared again after it was put back is refused itself.
 *
 * @param {[LoginCopy, LoginFile][]} held - The copies and what they hold
 * @param {LoginFile} own - The account's own file
 * @param {{ taken: string | null, restored: string | null }} moved - The login
 * the account took from a job, and the one it got back
 */
const noteRenewed = (held, own, { taken, restored }) => {
  const key = own.login?.key;
  if (!key) {
    return;
  }
  const renewed =
    key !== restored &&
    (key === taken || held.some(([{ lent }]) => lent.renewed === key));
  for (const [{ lent }, { login }] of held) {
    if (login?.key === key) {
      lent.renewed = renewed ? key : undefined;
    }
  }
};

/**
 * Brings the account's own login file and its copies level. Each copy's `lent`
 * follows, and its `event` says what happened to it.
 *
 * @param {{ path: string, mode: number }} target - The account's own file
 * @param {LoginCopy[]} copies - The copies in use
 * @param {{ shape: StoredLoginShape, now: number }} options - What the files
 * hold, and the time
 * @returns {Promise<void>}
 */
export const levelLogins = async (target, copies, { shape, now }) => {
  let own = await readLogin(target.path, shape);
  /** @type {[LoginCopy, LoginFile][]} */
  const held = [];
  /** @type {Parameters<typeof noteRenewed>[2]} */
  const moved = { taken: null, restored: null };
  for (const copy of copies) {
    const file = await readCopy(copy, shape);
    if (!file) {
      continue;
    }
    held.push([copy, file]);
    adoptKey(copy, [file, own]);
    const latest = now + shape.aheadMs;
    const next =
      isBetter(own, file, { lent: copy.lent, latest }) &&
      withLogin(own, file, shape);
    if (next) {
      await writeFileAtomic(target.path, next.text, { mode: target.mode });
      const key = loginKey(next);
      const back = !own.login && key === copy.lent.renewed;
      moved[back ? 'restored' : 'taken'] = key;
      own = next;
      copy.lent.key = key;
      copy.event = 'taken';
    }
  }

  noteRenewed(held, own, moved);

  for (const [copy, file] of held) {
    if (copy.ended || !own.login || !isOutdated(own, file, copy.lent)) {
      continue;
    }
    // Recorded first: a copy that can't be written is not tried every second.
    copy.lent.key = own.login.key;
    copy.event = 'given';
    await writeFileAtomic(copy.path, own.text, { mode: copy.mode });
  }
};
