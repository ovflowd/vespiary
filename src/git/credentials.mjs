import { z } from 'zod';

import { invalid, isVespiaryError } from '#core/errors.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { parseInput } from '#core/validation.mjs';
import { readInLine } from '#store/page-reads.mjs';

import { cliAccountToken } from './cli-tokens.mjs';
import {
  APP_TRANSPORT_PERMISSIONS,
  HTTPS_USERNAMES,
  REFRESH_BEFORE_MS,
} from './constants.mjs';
import { credentialWait, needsCredential } from './credential-wait.mjs';
import {
  apiBase,
  installationBase,
  installationRepository,
  webBase,
} from './hosts.mjs';
import { canAskAgain, expectOk, hostRequest } from './http.mjs';
import { mintInstallationToken } from './minting.mjs';

/** @import { RepositoryTarget } from './hosts.mjs' */
/** @import { HostResponse } from './http.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { GitAccount, GitAccountRecord, HostDeps, Transport } from './types.d.ts' */

/** What an `oauth` account keeps in its secret. */
const oauthSecretSchema = z.strictObject({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullable().default(null),
  clientSecret: z.string().min(1).nullable().default(null),
});

/** @typedef {z.output<typeof oauthSecretSchema>} OauthSecret */

/**
 * @typedef {object} CredentialDeps
 * @property {Pick<Services, 'git' | 'secrets'>} services - Accounts and
 * secrets
 * @property {HostDeps} host - fetch, the clock and binaries
 */

/**
 * An account's stored secret, in-process only. Refused when the account moved
 * since the caller read it, or its new secret would go to the old address.
 *
 * @param {Pick<Services, 'git'>} services - The accounts
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<string>} The plaintext
 */
export const accountSecret = async (services, account) => {
  if (!account.secretRef) {
    throw invalid(`git account ${account.label} has no secret`);
  }

  return services.git.secretSnapshot(account);
};

/**
 * Parses an `oauth` account's secret.
 *
 * @param {string} value - The stored JSON
 * @returns {OauthSecret} The tokens
 */
export const parseOauthSecret = value => {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = { accessToken: value };
  }

  return parseInput(oauthSecretSchema, parsed, 'oauth secret');
};

const refreshLocks = createKeyedLocks();

/** The refresh token expired or was revoked. GitHub and Gitea have their own
 * names for that, and GitHub reports it with status 200. */
const SIGNED_OUT = new Set([
  'invalid_grant',
  'bad_refresh_token',
  'unauthorized_client',
]);

/**
 * Mark only temporary host failures while acquiring a transport credential.
 * @param {unknown} error - Host or configuration failure
 * @returns {never} Rethrows permanent refusals unchanged
 */
const acquisitionFailed = error => {
  if (isVespiaryError(error) && !needsCredential(error) && canAskAgain(error)) {
    // Keep HostHttpError and its retry headers for the CI observer.
    Object.assign(error, credentialWait(error.message));
  }
  throw error;
};

/**
 * @param {HostResponse} response - Answer to a refresh
 * @returns {any} The new tokens
 */
const refreshedTokens = response => {
  if (SIGNED_OUT.has(response.body?.error)) {
    throw credentialWait('the OAuth login expired, sign in again');
  }
  expectOk(response, 'refresh the OAuth token');
  const body = response.body ?? {};
  if (typeof body.access_token !== 'string') {
    throw invalid(
      `refreshing the OAuth token failed: ${body.error ?? 'no token'}`
    );
  }
  return body;
};

/**
 * Whether an OAuth token is about to expire and can be refreshed: the host gave
 * a refresh token, and GitHub Apps also need the client secret.
 *
 * @param {CredentialDeps} deps - The clock
 * @param {GitAccountRecord} account - An `oauth` account
 * @param {OauthSecret} secret - Its tokens
 * @returns {boolean} True when it is time to refresh it
 */
const isDue = (deps, account, secret) =>
  account.expiresAt !== null &&
  account.expiresAt - deps.host.now() < REFRESH_BEFORE_MS &&
  Boolean(secret.refreshToken && account.clientId) &&
  (account.hostType !== 'github' || Boolean(secret.clientSecret));

/**
 * Refreshes an OAuth token when it is due. Stores the new tokens.
 *
 * @param {CredentialDeps} deps - Services and host access
 * @param {GitAccountRecord} account - An `oauth` account
 * @param {OauthSecret} secret - Its tokens
 * @returns {Promise<{token:string,expiresAt:number|null}>} Current credential
 */
const refreshed = async (deps, account, secret) => {
  if (!isDue(deps, account, secret)) {
    return { token: secret.accessToken, expiresAt: account.expiresAt };
  }

  const path =
    account.hostType === 'gitlab'
      ? '/oauth/token'
      : '/login/oauth/access_token';
  const url = webBase(account) + path;
  let body;
  try {
    const response = await hostRequest(deps.host.fetch, url, {
      method: 'POST',
      form: {
        grant_type: 'refresh_token',
        refresh_token: /** @type {string} */ (secret.refreshToken),
        client_id: /** @type {string} */ (account.clientId),
        ...(secret.clientSecret ? { client_secret: secret.clientSecret } : {}),
      },
    });
    body = refreshedTokens(response);
  } catch (error) {
    acquisitionFailed(error);
  }

  const next = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? secret.refreshToken,
    clientSecret: secret.clientSecret,
  };
  const updated = await deps.services.git.updateAccount(
    account.id,
    {
      secret: JSON.stringify(next),
      expiresAt: body.expires_in
        ? deps.host.now() + Number(body.expires_in) * 1000
        : null,
    },
    { revision: account.connectionRevision ?? 0 }
  );

  return { token: next.accessToken, expiresAt: updated.expiresAt };
};

/**
 * The token of an OAuth login, refreshed when it is due.
 *
 * @param {CredentialDeps} deps - Services and host access
 * @param {GitAccountRecord} account - An `oauth` account
 * @returns {ReturnType<typeof refreshed>} Current credential
 */
const oauthCredential = async (deps, account) => {
  const { git } = deps.services;
  const current = await git.oauthSnapshot(account);
  const secret = parseOauthSecret(current.secret);

  if (!isDue(deps, current.account, secret)) {
    return refreshed(deps, current.account, secret);
  }

  return git.refreshAlone(account.id, async () => {
    const latest = await git.oauthSnapshot(account);

    return refreshed(deps, latest.account, parseOauthSecret(latest.secret));
  });
};

/**
 * The expiry a person has to act on. An OAuth sign-in renews at its next use,
 * except on GitHub, where that takes a client secret it may not have. A CLI
 * login renews all the time, so it is dead once its expiry has passed.
 *
 * @param {Pick<GitAccount, 'method' | 'hostType' | 'clientId' | 'expiresAt'>} account - The account
 * @param {number} now - The time
 * @returns {number | null} When to sign in again, or null
 */
export const signInExpiry = (
  { method, hostType, clientId, expiresAt },
  now
) => {
  const renews =
    method === 'cli'
      ? expiresAt !== null && expiresAt > now
      : method === 'oauth' && Boolean(clientId) && hostType !== 'github';
  return renews ? null : expiresAt;
};

/**
 * An HTTPS token for an account: the stored one, a refreshed OAuth token,
 * the one its gh or glab holds, or a GitHub App installation token minted
 * for the one repository.
 *
 * @param {CredentialDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @param {{ repo?: string | null, jobPush?:boolean, permissions?: Readonly<Record<string, string>> }}
 * [scope] - The repository an App token is for, and its permissions (clone
 * and push by default)
 * @returns {Promise<{ token: string, expiresAt: number | null, minted: boolean,workflows?:boolean,refreshDetail?:string, apiHost:HostDeps,checkCurrent?:()=>Promise<void> }>}
 * The token, its expiry and whether it was minted now
 */
export const httpsToken = async (deps, account, scope = {}) => {
  if (account.method === 'cli') {
    return cliAccountToken(deps, account);
  }

  if (account.method === 'oauth') {
    return refreshLocks.run(account.id, async () => {
      // A page may ask too, and what it reads decides about a refresh.
      const credential = await readInLine(() => oauthCredential(deps, account));
      return { apiHost: deps.host, ...credential, minted: false };
    });
  }

  const secret = await accountSecret(deps.services, account);
  if (account.method === 'token') {
    return {
      apiHost: deps.host,
      token: secret,
      expiresAt: account.expiresAt,
      minted: false,
    };
  }

  if (account.method === 'github-app') {
    if (!scope.repo) {
      throw invalid('a GitHub App token is minted for one repository');
    }

    const minted = await mintInstallationToken(
      deps.host,
      {
        apiUrl: /** @type {string} */ (apiBase(account)),
        appId: /** @type {string} */ (account.appId),
        privateKey: secret,
      },
      {
        path: scope.repo,
        jobPush: scope.jobPush,
        permissions: { ...(scope.permissions ?? APP_TRANSPORT_PERMISSIONS) },
      }
    ).catch(acquisitionFailed);

    return { apiHost: deps.host, ...minted, minted: true };
  }

  throw invalid(`git account ${account.label} uses SSH, not a token`);
};

/**
 * The HTTPS username git sends with an account's token.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {string} The username
 */
export const httpsUsername = account => {
  if (account.method === 'github-app') {
    return HTTPS_USERNAMES['github-app'];
  }

  if (account.username) {
    return account.username;
  }

  const login =
    account.connection?.inspection.login ?? account.lastCheck?.login;
  if (login && account.hostType !== 'gitlab') {
    return login;
  }

  return HTTPS_USERNAMES[account.hostType];
};

/**
 * A current API bearer and the fetch it goes with.
 *
 * @param {CredentialDeps} deps - Services and host
 * @param {GitAccountRecord} account - Token, OAuth or CLI account
 * @returns {Promise<{token:string, apiHost:HostDeps}>} API access
 */
export const apiCredential = (deps, account) => httpsToken(deps, account);

/**
 * Build a Git credential scoped to its installation and operation.
 *
 * @param {CredentialDeps} deps - Services and host access
 * @param {GitAccountRecord} account - The account
 * @param {RepositoryTarget} repo - The repository
 * @param {boolean|'push'} [write] - Write probe or actual job publication
 * @returns {Promise<{transport: Transport, minted: boolean, workflows?:boolean, checkCurrent?:()=>Promise<void>}>} The credential
 */
export const transportFor = async (deps, account, repo, write = false) => {
  const base = installationBase(account);
  const path = installationRepository(base, repo, account.method);
  const installationPath = new URL(base).pathname.replace(/\/+$/, '');
  if (account.method === 'ssh') {
    const privateKey = await accountSecret(deps.services, account);

    return {
      transport: { kind: 'ssh', host: repo.host, privateKey },
      minted: false,
    };
  }

  const token = await httpsToken(deps, account, {
    repo: path,
    jobPush: write === 'push',
    ...(write ? {} : { permissions: { contents: 'read', metadata: 'read' } }),
  });

  return {
    minted: token.minted,
    workflows: token.workflows,
    checkCurrent: token.checkCurrent,
    transport: {
      kind: 'https',
      host: repo.host,
      ...(installationPath ? { installationPath } : {}),
      username: httpsUsername(account),
      password: token.token,
      expiresAt: token.expiresAt,
      ...(token.refreshDetail ? { refreshDetail: token.refreshDetail } : {}),
    },
  };
};
