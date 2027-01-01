import { conflict, forbidden, hasErrorCode, invalid } from '#core/errors.mjs';
import { isVendorUrl } from '#core/net.mjs';
import { recordTerms } from '#integrations/terms.mjs';
import {
  inspectConnection,
  validateReplacement,
} from '#src/githosts/connection.mjs';

import { accountSecret, parseOauthSecret } from './credentials.mjs';
import { webBase } from './hosts.mjs';

/** @import { ConnectionDeps } from '#src/githosts/connection.mjs' */
/** @import { Connection } from '#src/githosts/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Identity } from './host-identity.mjs' */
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
 * @param {Pick<Services, 'git'>} services - The accounts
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
 * Verify a managed device credential before claiming its account write.
 * @param {ConnectionDeps} deps - Host services
 * @param {DeviceStart} input - Sign-in parameters
 * @param {string} token - Candidate token
 * @param {number|null} expiresAt - Reported expiry
 * @returns {Promise<Connection|undefined>} Verified report
 */
const verifyDeviceToken = async (deps, input, token, expiresAt) => {
  if (!input.connection) {
    return undefined;
  }
  const state = await inspectConnection(
    deps,
    { kind: input.hostType, baseUrl: input.connection.baseUrl },
    {
      auth: 'device',
      selected: input.connection.selection,
      token,
      expiresAt,
    }
  );
  validateReplacement(state, input.replacement?.connection?.inspection);
  state.legacyTools = input.replacement?.connection?.legacyTools;
  return state;
};

/**
 * Do not give the device code to a different host.
 * @param {DeviceStart} input - Device flow target
 * @param {any} body - Device code response
 * @returns {string} Browser verification URL
 */
export const verificationLink = (input, body) => {
  const host = new URL(webBase(input)).host;
  for (const value of [body.verification_uri_complete, body.verification_uri]) {
    const url = typeof value === 'string' ? URL.parse(value) : null;
    if (url && isVendorUrl(url, [host], { exact: true })) {
      return value;
    }
  }
  throw invalid(`${input.host} returned no https link to enter the code at`);
};

/**
 * A managed connection is replaced only through its own sign-in.
 * @param {GitAccountRecord | undefined} existing - The account of that label
 * @param {DeviceStart} input - Sign-in parameters
 */
const assertConnectionUnchanged = (existing, input) => {
  const managed = existing?.connection || input.connection;
  if (
    (existing && managed && !input.replacement) ||
    (input.replacement && existing?.id !== input.replacement.id)
  ) {
    throw conflict('Git host connection changed. Refresh and retry');
  }
};

/**
 * Stores a device sign-in's token as an `oauth` account: a new one, or the
 * one of that label signed in again, which keeps its client secret unless
 * the sign-in gave another.
 *
 * @param {{ services: Pick<Services, 'git' | 'secrets' | 'kv' | 'terms' | 'audit'>,
 * host: HostDeps }}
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
  assertConnectionUnchanged(existing, input);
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
  const state = await verifyDeviceToken(
    { services, host },
    input,
    body.access_token,
    expiresAt
  );
  if (!claim()) {
    return null;
  }
  return saveSignIn(services, owner, input, {
    id: existing?.id,
    secret,
    expiresAt: state?.inspection.expiresAt ?? expiresAt,
    state,
  });
};

/**
 * Writes a finished sign-in to the audit log. A person's own is noted without
 * its label: nobody learns what somebody else calls theirs.
 *
 * @param {Pick<Services, 'audit'>} services - The audit log
 * @param {DeviceOwner} owner - Who started it
 * @param {DeviceStart} input - Where they signed in
 * @param {{ id: string, again: boolean }} account - The account, and whether it
 * was there before
 * @returns {Promise<unknown>} Once it is written
 */
const recordSignIn = (services, owner, input, { id, again }) => {
  const { label, host, method = 'oauth', connection, replacement } = input;

  if (owner.personId) {
    return services.audit.record({
      actor: owner.actor,
      actorPersonId: owner.personId,
      via: 'web',
      action: again ? 'git.personal.renew' : 'git.personal.connect',
      target: id,
      data: { host, method },
    });
  }

  return services.audit.record({
    actor: owner.actor,
    via: method === 'cli' ? 'cli-login' : 'device-flow',
    action: saveAction(again, replacement),
    target: id,
    data: { label, host, method, capabilities: connection?.selection },
  });
};

/**
 * Why a sign-in failed for good, or null when the next poll may still store it.
 *
 * @param {{input:DeviceStart}} session - The sign-in
 * @param {unknown} error - What storing it threw
 * @returns {string | null} The reason, for who started it
 */
export const lastingFailure = ({ input }, error) => {
  if (hasErrorCode(error, 'E_FORBIDDEN')) {
    return /** @type {Error} */ (error).message;
  }

  return input.connection &&
    (hasErrorCode(error, 'E_INVALID') || hasErrorCode(error, 'E_CONFLICT'))
    ? 'The credential could not be verified or the connection changed. Start a new sign-in.'
    : null;
};

/**
 * Refuses what a sign-in brings once who started it lost that right: the code
 * can be entered minutes after they were let in. Call it first inside the
 * transaction that stores it, as it takes the lock on people.
 *
 * @param {Pick<Services, 'git'>} services - A person's accounts
 * @param {DeviceOwner} owner - Who started it
 * @returns {Promise<void>}
 */
const assertOwnerHolds = async (services, owner) => {
  if (owner.personId) {
    await services.git.of(owner.personId).assertPasskeysSame(owner.given);
  }

  const holds = await owner.holds?.();

  if (holds === false) {
    throw forbidden('who started this sign-in is not an owner any more');
  }
};

/**
 * Commit the account, terms and history before retiring an old CLI login.
 *
 * @param {Pick<Services, 'git' | 'kv' | 'terms' | 'audit'>} services - Account services
 * @param {DeviceOwner} owner - Who started the sign-in
 * @param {DeviceStart} input - Sign-in destination
 * @param {{id?:string, expectedDir?:string, secret:string,
 * expiresAt:number|null, state?:Connection,
 * identity?:Identity}} login - Verified credentials, prior account and, for a person's own, whose they are
 * @returns {Promise<string>} The saved account id
 */
export const saveSignIn = (services, owner, input, login) =>
  services.kv.transaction(async () => {
    await assertOwnerHolds(services, owner);
    const { id, expectedDir, secret, expiresAt, state, identity } = login;
    const { replacement } = input;
    const { label, host, hostType, method = 'oauth', apiUrl = null } = input;
    let account;
    if (id) {
      account = await services.git.updateAccount(
        id,
        {
          secret,
          expiresAt,
          ...(method === 'cli' && { apiUrl }),
          ...(replacement && { clientId: input.clientId }),
        },
        replacement
          ? { state, revision: replacement.connectionRevision ?? 0 }
          : expectedDir
      );
    } else {
      account = await services.git.createAccount(
        {
          label,
          host,
          hostType,
          apiUrl,
          method,
          clientId: method === 'oauth' ? input.clientId : undefined,
          secret,
          expiresAt,
          isDefault: input.isDefault ?? false,
        },
        state
      );
    }
    if (owner.receipt) {
      await recordTerms(services, owner.receipt, account.id);
    }
    if (identity) {
      const { check, emails } = identity;
      await services.git.recordAccountCheck(account.id, { check, emails });
    }
    await recordSignIn(services, owner, input, {
      id: account.id,
      again: Boolean(id),
    });
    return account.id;
  });

/**
 * @param {boolean} again - Whether an account was signed in again
 * @param {unknown} replacement - Managed connection being replaced
 * @returns {string} The audit action
 */
const saveAction = (again, replacement) => {
  if (replacement) {
    return 'git.account.permissions';
  }
  return again ? 'git.account.update' : 'git.account.create';
};
