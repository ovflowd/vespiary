import { signal } from '@preact/signals';

import { platformLabel } from './format.mjs';

/** @import * as LibphonenumberModule from '../vendor/libphonenumber/libphonenumber.mjs' */

/**
 * @typedef {object} IdentityText
 * @property {'phone' | 'handle' | 'id'} kind - A phone number, a username or
 * a numeric or opaque user id
 * @property {string} text - How it reads, such as `+49 1511 2345678`,
 * `@casey` or the id itself
 */

/** @typedef {typeof LibphonenumberModule} PhoneNumbers */

/** Platforms whose user ids are phone numbers, stored as bare digits. */
const PHONE_PLATFORMS = new Set(['whatsapp']);

/** A phone number as people write it, as the server reads one. */
const PHONE_TEXT = /^\+?[\d\s().-]+$/;

/** What a user id looks like where it is not a phone number. */
const USER_IDS = /** @type {Record<string, RegExp>} */ ({
  telegram: /^-?\d+$/,
  discord: /^\d+$/,
  slack: /^[UW][A-Z\d]+$/,
});

/** A Brazilian mobile without its leading 9, as WhatsApp still reports many. */
const BR_LEGACY_MOBILE = /^(55\d{2})([6-9]\d{7})$/;

/** A Mexican mobile after the old 1, as WhatsApp reports them. */
const MX_LEGACY_MOBILE = /^521(\d{10})$/;

/** libphonenumber-js once loaded, null until then. */
const phoneNumbers = signal(/** @type {PhoneNumbers | null} */ (null));

/** @type {Promise<void> | undefined} */
let loading;

/**
 * Fetches libphonenumber-js into the signal. A failed fetch leaves numbers as
 * plain digits.
 *
 * @returns {Promise<void>}
 */
const fetchPhoneNumbers = async () => {
  try {
    phoneNumbers.value =
      await import('../vendor/libphonenumber/libphonenumber.mjs');
  } catch {
    phoneNumbers.value = null;
  }
};

/**
 * Loads libphonenumber-js, once: it is only fetched where a phone number is
 * shown. Numbers read as plain digits until it is in.
 *
 * @returns {Promise<void>} Settles once it is loaded, or failed to
 */
export const loadPhoneNumbers = () => {
  loading ??= fetchPhoneNumbers();

  return loading;
};

/**
 * libphonenumber-js, starting to load it the first time it is asked for.
 *
 * @returns {PhoneNumbers | null} The library, or null while it loads
 */
const phoneLibrary = () => {
  void loadPhoneNumbers();

  return phoneNumbers.value;
};

/**
 * The digits of a number as its country writes them today, for showing it:
 * a Brazilian mobile gets the 9 it lacks in old WhatsApp ids, a Mexican one
 * loses the old 1. What is stored and matched stays as it was.
 *
 * @param {string} digits - The number's digits, country code first
 * @returns {string} The digits to format
 */
const currentDigits = digits =>
  digits.replace(BR_LEGACY_MOBILE, '$19$2').replace(MX_LEGACY_MOBILE, '52$1');

/**
 * Whether a platform's user ids are phone numbers.
 *
 * @param {string} platform - Platform id
 * @returns {boolean} True for WhatsApp
 */
const isPhonePlatform = platform => PHONE_PLATFORMS.has(platform);

/**
 * A phone number written for dialling from abroad, such as
 * `+55 62 99663 6283`; with only its `+` when its digits fit no country's
 * format, or while the formatter loads.
 *
 * @param {string} digits - The number's digits, country code first
 * @returns {string} The number
 */
export const formatPhone = digits => {
  const current = currentDigits(digits);

  return (
    phoneLibrary()
      ?.parsePhoneNumberFromString(`+${current}`)
      ?.formatInternational() ?? `+${digits}`
  );
};

/**
 * How a chat identity reads: a phone number formatted, a username after an
 * `@`, a user id as it is.
 *
 * @param {string} platform - Platform id
 * @param {string} id - The identity as stored
 * @returns {IdentityText} Its kind and text
 */
export const identityText = (platform, id) => {
  if (isPhonePlatform(platform) && PHONE_TEXT.test(id)) {
    return { kind: 'phone', text: formatPhone(id.replaceAll(/\D/g, '')) };
  }

  const userId = USER_IDS[platform];

  if (!userId || userId.test(id)) {
    return { kind: 'id', text: id };
  }

  return { kind: 'handle', text: `@${id.replace(/^@/, '')}` };
};

/**
 * A chat identity in words, for screen readers and messages: the platform,
 * then the identity, an id said to be one.
 *
 * @param {string} platform - Platform id
 * @param {string} id - The identity as stored
 * @returns {string} Such as `Telegram ID 123456789`
 */
export const identityName = (platform, id) => {
  const { kind, text } = identityText(platform, id);

  return `${platformLabel(platform)} ${kind === 'id' ? `ID ${text}` : text}`;
};
