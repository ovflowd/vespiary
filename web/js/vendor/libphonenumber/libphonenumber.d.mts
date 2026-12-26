// Written by scripts/vendor-libphonenumber.mjs: the parts of libphonenumber-js
// the dashboard uses, typed after its own declarations.

/** A parsed phone number. */
export interface PhoneNumber {
  /** In E.164, such as `+4915112345678`. */
  number: string;
  /** The country calling code, such as `49`. */
  countryCallingCode: string;
  /** The number after the country calling code. */
  nationalNumber: string;
  /** The country, when the number tells it. */
  country?: string;
  /** Whether its length fits its country. */
  isPossible(): boolean;
  /** Whether it matches its country's number patterns. */
  isValid(): boolean;
  /** Formatted for dialling from abroad, such as `+49 1511 2345678`. */
  formatInternational(): string;
}

/**
 * Parses a number.
 *
 * @param {string} text - The number, with its country calling code
 * @returns {PhoneNumber | undefined} The number, or undefined when the text is none
 */
export function parsePhoneNumberFromString(
  text: string
): PhoneNumber | undefined;
