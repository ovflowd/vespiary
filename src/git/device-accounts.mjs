import { conflict } from '#core/errors.mjs';
import { recordTerms } from '#integrations/terms.mjs';

import { accountSecret, parseOauthSecret } from './credentials.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { DeviceOwner, DeviceStart } from './device.mjs' */
/** @import { GitAccountRecord, HostDeps } from './types.d.ts' */

/**
 * The account of a label, if there is one.
 *
 * @param {Pick<Services, 'git'>} services - The accounts
 * @param {DeviceStart} input - The sign-in and label
 * @returns {Promise<GitAccountRecord | undefined>} The account
 */
export const accountNamed = async (services, input) => {
  const accounts = await services.git.listAccounts();
  const existing = accounts.find(account => account.label === input.label);

  if (
    existing &&
    (existing.host !== input.host ||
      existing.hostType !== input.hostType ||
      existing.apiUrl !== (input.apiUrl ?? null) ||
      (existing.method === 'oauth' &&
        input.method !== 'cli' &&
        existing.clientId !== input.clientId))
  ) {
    throw conflict(
      `git account ${input.label} belongs to another host or app; pick another label`
    );
  }

  return existing;
};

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
 * @param {{ services: Pick<Services, 'git' | 'secrets' | 'kv' | 'terms' | 'audit'>,
 * host: Pick<HostDeps, 'now'> }}
 * deps - The accounts and the clock
 * @param {{input:DeviceStart, owner:DeviceOwner}} session - Sign-in and owner
 * @param {any} body - The token response
 * @param {() => boolean} claim - Claims the pending write
 * @returns {Promise<string|null>} The account id unless cancelled
 */
export const storeToken = async (
  { services, host },
  { input, owner },
  body,
  claim
) => {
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
  return saveSignIn(services, owner, input, {
    id: existing?.id,
    secret,
    expiresAt,
  });
};

/**
 * Commit the account, terms and history before retiring an old CLI login.
 *
 * @param {Pick<Services, 'git' | 'kv' | 'terms' | 'audit'>} services - Account services
 * @param {DeviceOwner} owner - Who started the sign-in
 * @param {DeviceStart} input - Sign-in destination
 * @param {{id?:string, expectedDir?:string, secret:string,
 * expiresAt:number|null}} login - Verified credentials and prior account
 * @returns {Promise<string>} The saved account id
 */
export const saveSignIn = (services, owner, input, login) =>
  services.kv.transaction(async () => {
    const { id, expectedDir, secret, expiresAt } = login;
    const { label, host, hostType, method = 'oauth', apiUrl = null } = input;
    let account;
    if (id) {
      account = await services.git.updateAccount(
        id,
        {
          secret,
          expiresAt,
          ...(method === 'cli' && { apiUrl }),
        },
        expectedDir
      );
    } else {
      account = await services.git.createAccount({
        label,
        host,
        hostType,
        apiUrl,
        method,
        clientId: method === 'oauth' ? input.clientId : undefined,
        secret,
        expiresAt,
        isDefault: input.isDefault ?? false,
      });
    }
    if (owner.receipt) {
      await recordTerms(services, owner.receipt, account.id);
    }
    await services.audit.record({
      actor: owner.actor,
      via: method === 'cli' ? 'cli-login' : 'device-flow',
      action: id ? 'git.account.update' : 'git.account.create',
      target: account.id,
      data: { label, host, method },
    });
    return account.id;
  });
