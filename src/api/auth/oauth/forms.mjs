import { z } from 'zod';

import { BOX_IDS } from '#access/catalogue.mjs';
import { TOKEN_PERMISSIONS } from '#services/constants.mjs';

import { MAX_PARAM_LENGTH } from './constants.mjs';
import { OAuthError } from './errors.mjs';

/**
 * One OAuth parameter: a single string, since a parameter must not be sent
 * twice (RFC 6749 §3.1), and an empty one counts as absent.
 */
const param = z
  .string()
  .max(MAX_PARAM_LENGTH)
  .optional()
  .transform(value => value || undefined);

/** How a client authenticates in the form (`client_secret_post`). */
const clientAuth = { client_id: param, client_secret: param };

/**
 * The authorization request (RFC 6749 §4.1.1, RFC 7636 §4.3, RFC 8707).
 * Other parameters are ignored, as OAuth asks.
 */
export const authorizeQuery = z.looseObject({
  client_id: param,
  redirect_uri: param,
  response_type: param,
  code_challenge: param,
  code_challenge_method: param,
  state: param,
  resource: param,
  scope: param,
});

/** The consent page's answer. */
export const consentForm = z.looseObject({
  request: param,
  decision: param,
  role: param,
  /** The dashboard page's key, which the consent page's script fills in. */
  page_key: param,
  // The switches, and the list of a page an older version showed.
  ...Object.fromEntries(
    [...TOKEN_PERMISSIONS, ...BOX_IDS].map(name => [
      `allow_${name}`,
      z.literal('on').optional(),
    ])
  ),
});

/** A token request: a code (RFC 6749 §4.1.3) or a refresh (§6). */
export const tokenForm = z.looseObject({
  grant_type: param,
  code: param,
  code_verifier: param,
  redirect_uri: param,
  resource: param,
  refresh_token: param,
  ...clientAuth,
});

/** A revocation request (RFC 7009 §2.1). */
export const revokeForm = z.looseObject({
  token: param,
  token_type_hint: param,
  ...clientAuth,
});

/** @typedef {z.output<typeof authorizeQuery>} AuthorizeQuery */
/** @typedef {z.output<typeof tokenForm>} TokenForm */
/** @typedef {z.output<typeof revokeForm>} RevokeForm */

/**
 * Parses a request's parameters, or returns null when one is repeated or
 * too long.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The parameters' schema
 * @param {unknown} value - The query or form
 * @returns {z.output<S> | null} The parameters
 */
export const readParams = (schema, value) => {
  const parsed = schema.safeParse(value ?? {});

  return parsed.success ? parsed.data : null;
};

/**
 * Parses a token or revocation request's parameters, refusing a repeated or
 * too long one as `invalid_request`.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The parameters' schema
 * @param {unknown} value - The form
 * @returns {z.output<S>} The parameters
 */
export const parseParams = (schema, value) => {
  const parsed = schema.safeParse(value ?? {});

  if (!parsed.success) {
    const names = [
      ...new Set(parsed.error.issues.map(issue => issue.path.join('.'))),
    ];

    throw new OAuthError(
      'invalid_request',
      `malformed parameter: ${names.join(', ')}`
    );
  }

  return parsed.data;
};

/**
 * A parameter that must be there.
 *
 * @param {string | undefined} value - The parameter
 * @param {string} name - Its name, for the error
 * @returns {string} The value
 */
export const required = (value, name) => {
  if (value === undefined) {
    throw new OAuthError('invalid_request', `${name} is missing`);
  }

  return value;
};
