import { conflict } from '#core/errors.mjs';

import { accountNamed } from './cli-sessions.mjs';
import { accountSecret, parseOauthSecret } from './credentials.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { DeviceStart } from './device.mjs' */
/** @import { GitAccountRecord, HostDeps } from './types.d.ts' */

/**
 * The client secret an `oauth` account kept, for a sign-in again that gives
 * none: the person rarely has it at hand, and GitHub refreshes need it.
 *
 * @param {Pick<Services, 'secrets'>} services - The secrets
 * @param {GitAccountRecord} account - The account signed in again
 * @returns {Promise<string | null>} The client secret, or null
 */
const keptClientSecret = async (services, account) => {
  if (account.method !== 'oauth') {
    return null;
  }

  try {
    const value = await accountSecret(services, account);

    return parseOauthSecret(value).clientSecret;
  } catch {
    // An unreadable old secret must not stop the new sign-in.
    return null;
  }
};

/**
 * Refuses a label that belongs to an account of another kind, which a
 * device sign-in would leave with a secret it cannot read.
 *
 * @param {GitAccountRecord | undefined} existing - The label's account
 * @param {string} label - The label
 * @returns {void}
 */
export const assertOauthLabel = (existing, label) => {
  if (existing && existing.method !== 'oauth') {
    throw conflict(
      `git account ${label} is not a device sign-in; pick another label`
    );
  }
};

/**
 * Stores a device sign-in's token as an `oauth` account: a new one, or the
 * one of that label signed in again, which keeps its client secret unless
 * the sign-in gave another.
 *
 * @param {{ services: Pick<Services, 'git' | 'secrets'>, host: Pick<HostDeps, 'now'> }}
 * deps - The accounts and the clock
 * @param {DeviceStart} input - The account
 * @param {any} body - The token response
 * @param {() => boolean} claim - Claims the pending write
 * @returns {Promise<string|null>} The account id unless cancelled
 */
export const storeToken = async ({ services, host }, input, body, claim) => {
  const existing = await accountNamed(services, input);
  assertOauthLabel(existing, input.label);
  let clientSecret = input.clientSecret ?? null;
  if (!clientSecret && existing) {
    clientSecret = await keptClientSecret(services, existing);
  }

  const secret = JSON.stringify({
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    clientSecret,
  });
  const expiresAt = body.expires_in
    ? host.now() + Number(body.expires_in) * 1000
    : null;
  if (!claim()) {
    return null;
  }
  if (existing) {
    const updated = await services.git.updateAccount(existing.id, {
      secret,
      expiresAt,
    });

    return updated.id;
  }

  const created = await services.git.createAccount({
    label: input.label,
    host: input.host,
    hostType: input.hostType,
    apiUrl: input.apiUrl ?? null,
    method: 'oauth',
    clientId: input.clientId,
    secret,
    expiresAt,
    isDefault: input.isDefault ?? false,
  });

  return created.id;
};
