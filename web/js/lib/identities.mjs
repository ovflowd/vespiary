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

/**
 * @typedef {object} IdentityDraft
 * @property {string | null} value - What adding stores, or null when the text
 * cannot be added yet
 * @property {string} [note] - What the text reads as, or what is missing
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

/** How many digits a phone number has, country code included (E.164). */
const PHONE_DIGITS = { min: 7, max: 15 };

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
 * shown or typed. Numbers read as plain digits until it is in.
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

/** The number the placeholder of a phone platform shows, formatted. */
const EXAMPLE_NUMBER = '4915112345678';

/** What the other platforms' placeholders show: a user id. */
const ID_PLACEHOLDERS = /** @type {Record<string, string>} */ ({
  telegram: '123456789',
  discord: '80351110224678912',
  slack: 'U0123ABCD',
});

/**
 * Whether a platform's user ids are phone numbers.
 *
 * @param {string} platform - Platform id
 * @returns {boolean} True for WhatsApp
 */
export const isPhonePlatform = platform => PHONE_PLATFORMS.has(platform);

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

/**
 * What a platform's identity input shows before anything is typed.
 *
 * @param {string} platform - Platform id
 * @returns {string | undefined} An example identity
 */
export const identityPlaceholder = platform =>
  isPhonePlatform(platform)
    ? formatPhone(EXAMPLE_NUMBER)
    : ID_PLACEHOLDERS[platform];

/**
 * Reads a phone number as it is typed, formatted or as bare digits: its
 * digits once there are enough for any country, and how it reads. A number
 * that does not fit its country is still added, with a warning, as WhatsApp
 * keeps some in older forms.
 *
 * @param {string} typed - The input's text
 * @returns {IdentityDraft} The digits to store and a note
 */
const phoneDraft = typed => {
  const digits = typed.replaceAll(/\D/g, '');

  if (!PHONE_TEXT.test(typed) || digits.length > PHONE_DIGITS.max) {
    return {
      value: null,
      note: 'Enter a phone number with its country code.',
    };
  }

  const shown = formatPhone(digits);

  if (digits.length < PHONE_DIGITS.min) {
    return { value: null, note: `${shown} is not a full number yet.` };
  }

  const parsed = phoneLibrary()?.parsePhoneNumberFromString(
    `+${currentDigits(digits)}`
  );

  if (parsed && !parsed.isPossible()) {
    return {
      value: digits,
      note: `Adds ${shown}, which doesn’t look like a full number for its country.`,
    };
  }

  return { value: digits, note: `Adds ${shown}.` };
};

/**
 * Reads an identity as it is typed: what adding it stores, and a note on what
 * it reads as. A phone number needs enough digits for any country; a username is
 * kept, with a warning, as the platform reports senders by user id.
 *
 * @param {string} platform - Platform id
 * @param {string} typed - The input's text
 * @returns {IdentityDraft} The value to store and a note
 */
export const identityDraft = (platform, typed) => {
  const text = typed.trim();

  if (!text) {
    return { value: null };
  }

  if (isPhonePlatform(platform)) {
    return phoneDraft(text);
  }

  const shown = identityText(platform, text);

  if (shown.kind === 'handle') {
    if (shown.text === '@') {
      return { value: null };
    }

    return {
      value: text,
      note: `${shown.text} is a username. ${platformLabel(platform)} names senders by user ID, so only an ID matches their messages.`,
    };
  }

  return { value: text };
};
