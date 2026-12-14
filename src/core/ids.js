import { randomBytes, randomInt } from "node:crypto";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
// No 0/O, 1/I/L or U so refs survive being read aloud or typed on a phone.
const REF_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

export const ID_PREFIX = Object.freeze({
  job: "j",
  request: "r",
  reply: "rp",
  approval: "a",
  account: "ac",
  project: "p",
  person: "pe",
  secret: "s",
  token: "t",
  node: "n",
  usage: "u",
  sample: "sm",
  audit: "au",
  credential: "c",
});

/**
 * @param {number} value
 * @param {number} length
 */
function encodeTime(value, length) {
  let out = "";
  let rest = value;
  for (let i = 0; i < length; i++) {
    out = CROCKFORD[rest % 32] + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

const RANDOM_LENGTH = 12;
let lastTime = -1;
/** @type {number[]} */
let lastRandom = [];

/** @returns {number[]} base32 digits */
function randomDigits() {
  return Array.from(randomBytes(RANDOM_LENGTH), (byte) => byte & 31);
}

/**
 * Adds one to the base32 digits in place; false when every digit wrapped.
 * @param {number[]} digits
 */
function increment(digits) {
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i] === 31) {
      digits[i] = 0;
    } else {
      digits[i] = /** @type {number} */ (digits[i]) + 1;
      return true;
    }
  }
  return false;
}

/**
 * Time-sortable id: `<prefix>_<10 chars of ms time><12 random chars>` (Crockford base32, lower case).
 * Ids made by this process in the same millisecond increase monotonically, like ULID, so `ORDER BY id`
 * matches creation order.
 * @param {string} prefix
 * @param {number} [now]
 */
export function newId(prefix, now = Date.now()) {
  if (now !== lastTime || !increment(lastRandom)) {
    lastTime = now;
    lastRandom = randomDigits();
  }
  return `${prefix}_${encodeTime(now, 10)}${lastRandom.map((digit) => CROCKFORD[digit]).join("")}`;
}

/** @param {number} [length] */
export function newApprovalRef(length = 4) {
  let out = "";
  for (let i = 0; i < length; i++) out += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return out;
}

/** @param {string} value */
export function normalizeApprovalRef(value) {
  return value.trim().toUpperCase();
}

/** @param {number} [bytes] */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

/** @param {number} [length] */
export function newShortCode(length = 8) {
  return newApprovalRef(length);
}
