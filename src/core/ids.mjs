import { randomBytes, randomInt } from 'node:crypto';

import {
  CROCKFORD,
  ID_RANDOM_LENGTH,
  ID_TIME_LENGTH,
  REF_ALPHABET,
} from './constants.mjs';
import { invalid } from './errors.mjs';

let lastTime = -1;

/** @type {number[]} */
let lastRandom = [];

/**
 * Encodes a timestamp as fixed-width Crockford base32.
 *
 * @param {number} value - Milliseconds since the epoch
 * @param {number} length - How many base32 digits to emit
 * @returns {string} The encoded time, most significant digit first
 */
const encodeTime = (value, length) => {
  let out = '';
  let rest = value;

  for (let i = 0; i < length; i++) {
    out = CROCKFORD[rest % 32] + out;
    rest = Math.floor(rest / 32);
  }

  return out;
};

/**
 * Draws fresh random base32 digits.
 *
 * @returns {number[]} `ID_RANDOM_LENGTH` digits between 0 and 31
 */
const randomDigits = () =>
  Array.from(randomBytes(ID_RANDOM_LENGTH), byte => byte & 31);

/**
 * Adds one to base32 digits in place.
 *
 * @param {number[]} digits - The digits, most significant first
 * @returns {boolean} False when every digit wrapped around
 */
const increment = digits => {
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i] !== 31) {
      digits[i] = /** @type {number} */ (digits[i]) + 1;

      return true;
    }

    digits[i] = 0;
  }

  return false;
};

/**
 * Picks random characters from an alphabet.
 *
 * @param {string} alphabet - The characters to pick from
 * @param {number} length - How many characters to pick
 * @returns {string} The random string
 */
const randomString = (alphabet, length) =>
  Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');

/**
 * Time-sortable id: `<prefix>_<10 chars of ms time><12 random chars>`
 * (Crockford base32, lower case). Ids made by this process in the same
 * millisecond increase monotonically, like ULID, so `ORDER BY id` matches
 * creation order.
 *
 * @param {string} prefix - The entity prefix from `ID_PREFIX`
 * @param {number} [now] - The creation time in ms
 * @returns {string} The new id
 */
export const newId = (prefix, now = Date.now()) => {
  if (now !== lastTime || !increment(lastRandom)) {
    lastTime = now;
    lastRandom = randomDigits();
  }

  const random = lastRandom.map(digit => CROCKFORD[digit]).join('');

  return `${prefix}_${encodeTime(now, ID_TIME_LENGTH)}${random}`;
};

/**
 * A short, unambiguous reference people type to answer an approval.
 *
 * @param {number} [length] - How many characters
 * @returns {string} The upper-case reference
 */
export const newApprovalRef = (length = 4) =>
  randomString(REF_ALPHABET, length);

/**
 * Normalizes a reference as people type it.
 *
 * @param {string} value - The typed reference
 * @returns {string} The trimmed, upper-case reference
 */
export const normalizeApprovalRef = value => value.trim().toUpperCase();

/**
 * A random secret token.
 *
 * @param {number} [bytes] - How many random bytes
 * @returns {string} The token, base64url encoded
 */
export const randomToken = (bytes = 32) =>
  randomBytes(bytes).toString('base64url');

/**
 * A short code from the unambiguous alphabet, for pairing and invites.
 *
 * @param {number} [length] - How many characters
 * @returns {string} The upper-case code
 */
export const newShortCode = (length = 8) => randomString(REF_ALPHABET, length);

/**
 * Prefer stable ids even when another item's name shadows one.
 *
 * @template {{ id: string, name: string }} T
 * @param {T[]} items - Available records
 * @param {string} ref - Id or name
 * @param {string} kind - Entity in the error message
 * @returns {T | undefined} The unique match, if any
 */
export const findByIdOrName = (items, ref, kind) => {
  const exact = items.find(item => item.id === ref);
  if (exact) {
    return exact;
  }

  const named = items.filter(item => item.name === ref);
  if (named.length > 1) {
    throw invalid(`ambiguous ${kind} name ${JSON.stringify(ref)}, use an id`);
  }

  return named[0];
};
