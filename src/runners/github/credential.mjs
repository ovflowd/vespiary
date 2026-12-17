import { invalid } from '#core/errors.mjs';

import {
  checkCredential,
  credentialSchema,
  parseCredential,
} from './options.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { RunnerPool } from '../types.d.ts' */
/** @import { GithubCredential, GithubOptions } from './types.d.ts' */

/** The only host whose accounts runners use: the API they call. */
const GITHUB_HOST = 'github.com';

/**
 * Checks that a git account can register runners: a GitHub App or a token
 * on github.com, with a secret. OAuth and SSH accounts cannot.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {void}
 */
export const checkRunnerAccount = account => {
  if (account.hostType !== 'github' || account.host !== GITHUB_HOST) {
    throw invalid(
      `git account ${account.label} is for ${account.host}: runners need a github.com account`
    );
  }

  if (account.method !== 'github-app' && account.method !== 'token') {
    throw invalid(
      `git account ${account.label} uses ${account.method}: runners need a GitHub App or a token account`
    );
  }

  if (!account.hasSecret) {
    throw invalid(`git account ${account.label} has no secret`);
  }
};

/**
 * A git account's secret as a runner credential.
 *
 * @param {GitAccountRecord} account - A GitHub App or token account
 * @param {string} secret - Its secret
 * @returns {GithubCredential} The credential
 */
export const accountCredential = (account, secret) => {
  checkRunnerAccount(account);

  const value =
    account.method === 'github-app'
      ? { type: 'app', appId: account.appId, privateKey: secret }
      : { type: 'token', token: secret.trim() };
  const parsed = credentialSchema.safeParse(value);

  if (!parsed.success) {
    throw invalid(
      `git account ${account.label} does not hold a GitHub App key or token runners can use`
    );
  }

  return parsed.data;
};

/**
 * The credential a GitHub pool registers runners with: its git account when
 * it names one, else its own secret. The version changes whenever the
 * credential may have, so the client is made again.
 *
 * @param {Pick<Services, 'git' | 'runners' | 'secrets'>} services - Git
 * accounts, pools and secrets
 * @param {RunnerPool} pool - The pool
 * @param {GithubOptions} options - Its options
 * @returns {Promise<{ credential: GithubCredential | null, version: string,
 * source: string }>} The credential, or null when none is set
 */
export const poolCredential = async (services, pool, options) => {
  if (options.account) {
    const account = await services.git.getAccount(options.account);
    const version = `account:${account.id}:${account.updatedAt}`;
    const source = `git account ${account.label}`;

    checkRunnerAccount(account);

    const secret = await services.secrets.resolve(account.secretRef);

    if (!secret) {
      throw invalid(`git account ${account.label} has no secret`);
    }

    const credential = accountCredential(account, secret);

    checkCredential(credential, options);

    return { credential, version, source };
  }

  const version = `pool:${pool.secretVersion}`;
  const secret = await services.runners.revealSecret(pool.id);

  if (!secret) {
    return { credential: null, version, source: 'none' };
  }

  const credential = parseCredential(secret);

  checkCredential(credential, options);

  return { credential, version, source: 'pool' };
};

/**
 * A pool's new fields with a GitHub pool's git account, given by id or
 * label, stored by id once checked: a github.com GitHub App or token
 * account with a secret. Other kinds and fields pass through.
 *
 * @template {{ options?: Record<string, unknown> }} T
 * @param {Pick<Services, 'git'>} services - Git accounts
 * @param {string} kind - The pool's kind
 * @param {T} input - The fields given
 * @returns {Promise<T>} The fields
 */
export const withAccount = async (services, kind, input) => {
  const given = input.options?.account;

  if (kind !== 'github' || typeof given !== 'string') {
    return input;
  }

  const account = await services.git.getAccount(given);

  checkRunnerAccount(account);

  return { ...input, options: { ...input.options, account: account.id } };
};
