import { z } from 'zod';

import { LOCAL_PROVIDER_IDS, PROVIDER_IDS } from './constants.mjs';

export const modelId = z
  .string()
  .regex(/^[^\p{Cc}]*$/u)
  .trim()
  .min(1)
  .max(200);

export const providerId = z.enum(PROVIDER_IDS);

/** A provider an account can belong to: local models need none. */
export const accountProviderId = providerId.refine(
  id => !(/** @type {readonly string[]} */ (LOCAL_PROVIDER_IDS).includes(id)),
  'local model providers need no account; pick another provider'
);
export const nonNegativeInt = z.number().int().min(0);
export const positiveInt = z.number().int().min(1);

export const slug = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,62}$/,
    'up to 63 lowercase letters, digits, - or _, starting with a letter or digit'
  );

export const envMap = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
  .default({});

export const extraArgs = z.array(z.string()).default([]);

/**
 * Plaintext on input; the settings service swaps it for a `secret:<id>` ref
 * before storing.
 */
export const secretValue = z.string().min(1);

export const httpUrl = z.url({ protocol: /^https?$/ });

/**
 * Whether `Intl` knows a time zone name.
 *
 * @param {string} value - An IANA time zone name
 * @returns {boolean} True for a known zone
 */
const isTimeZone = value => {
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
  } catch {
    return false;
  }
};

/**
 * Whether a string is exactly an http(s) origin: no path, query or trailing
 * slash.
 *
 * @param {string} value - The candidate origin
 * @returns {boolean} True for an origin such as `https://example.com`
 */
const isOrigin = value => {
  const url = URL.parse(value);

  return (
    url !== null &&
    url.origin === value &&
    (url.protocol === 'https:' || url.protocol === 'http:')
  );
};

export const timezone = z.string().refine(isTimeZone, 'unknown IANA time zone');

export const origin = z
  .string()
  .refine(
    isOrigin,
    'must be an origin such as https://vespiary.example.com (no path or trailing slash)'
  );
