import { missingCliMessage } from '#core/cli-missing.mjs';
import { minimalEnv } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';

import { accountHome } from './accounts.mjs';
import {
  accountAuthError,
  CLAUDE_OAUTH_TOKEN_PREFIX,
  KEY_CHECKS,
  KEY_CHECK_TIMEOUT_MS,
} from './constants.mjs';

/** @import { Account } from '#services/types.d.ts' */
/**
 * @import {
 *   AccountTester,
 *   ProviderAdapter,
 *   TesterDeps,
 *   TestResult,
 * } from './types.d.ts'
 */

/**
 * Asks the CLI itself whether a `cli_login` account's home is signed in.
 *
 * @param {ProviderAdapter} adapter - The account's provider
 * @param {TesterDeps} deps - VESPIARY_HOME, settings and environment
 * @param {Account} account - The account to test
 * @param {string} [stage] - Private home for a pending login
 * @returns {Promise<TestResult>} Whether the CLI is installed and logged in
 */
const testLogin = async (adapter, deps, account, stage) => {
  const providers = await deps.providers();
  const loginEnv = adapter.credentialEnvFor(
    'cli_login',
    null,
    stage ?? accountHome(deps.home, account.id)
  );
  const result = await adapter.detect({
    settings: providers[adapter.id],
    allProviders: providers,
    env: {
      ...minimalEnv(deps.env ?? process.env),
      ...loginEnv,
      ...(stage && { HOME: stage }),
    },
  });
  if (!result.installed) {
    return {
      ok: false,
      failure: 'cli',
      detail:
        result.errorCode === 'ENOENT'
          ? missingCliMessage(adapter.label, deps.node)
          : (result.detail ?? `${adapter.label} CLI is not installed`),
    };
  }

  if (result.authenticated === false) {
    const vars = Object.entries(loginEnv)
      .map(([name, value]) => `${name}=${value}`)
      .join(' ');

    return {
      ok: false,
      failure: 'auth',
      detail: `not logged in: run the CLI's login with ${vars || 'its default home'}`,
    };
  }

  return {
    ok: true,
    detail: result.authenticated
      ? 'logged in'
      : `${adapter.label} is installed; it does not report its login state`,
  };
};

/**
 * Checks the shape of a Claude Code OAuth token; it is only verified when a
 * run uses it.
 *
 * @param {string} token - The stored token
 * @returns {TestResult} Whether it looks like an OAuth token
 */
const testOauthToken = token =>
  token.startsWith(CLAUDE_OAUTH_TOKEN_PREFIX)
    ? {
        ok: true,
        detail: 'looks like a Claude Code OAuth token (verified on first use)',
      }
    : {
        ok: false,
        failure: 'auth',
        detail:
          'not a Claude Code OAuth token (create one with `claude setup-token`)',
      };

/**
 * Checks an API key against the provider's model list, when it has one.
 *
 * @param {ProviderAdapter} adapter - The key's provider
 * @param {typeof fetch} doFetch - The fetch implementation
 * @param {string} key - The stored API key
 * @returns {Promise<TestResult>} Whether the provider accepted the key
 */
const testApiKey = async (adapter, doFetch, key) => {
  const check = KEY_CHECKS[adapter.id];
  if (!check) {
    return {
      ok: true,
      detail: "stored; this provider's keys are verified when a job runs",
    };
  }

  if (/[\r\n]/.test(key)) {
    return { ok: false, failure: 'auth', detail: 'Invalid key format' };
  }
  const host = new URL(check.url).host;
  try {
    const response = await doFetch(check.url, {
      redirect: 'error',
      headers: check.headers(key),
      signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel();

    if (response.ok) {
      return { ok: true, detail: 'key accepted' };
    }

    const detail = check.errors?.[response.status];
    if (detail) {
      return { ok: false, status: response.status, detail };
    }

    if (response.status === 401) {
      return {
        ok: false,
        status: response.status,
        detail: `key rejected (HTTP ${response.status})`,
      };
    }

    return {
      ok: false,
      status: response.status,
      detail: `unexpected HTTP ${response.status} from ${host}`,
    };
  } catch (error) {
    return {
      ok: false,
      failure: 'network',
      detail: `could not reach ${host}: ${scrubText(/** @type {Error} */ (error).message, 300, key)}`,
    };
  }
};

/**
 * The account tester the accounts service calls for `POST /accounts/:id/test`.
 *
 * @param {ProviderAdapter} adapter - The provider whose accounts it tests
 * @param {TesterDeps} deps - VESPIARY_HOME, settings, environment and fetch
 * @returns {AccountTester} Tests one account with its stored credential
 */
export const createAccountTester =
  (adapter, deps) => async (account, credential, stage) => {
    const authError = accountAuthError(adapter.id, account.authKind);
    if (authError) {
      return {
        ok: false,
        failure: 'auth',
        detail: authError,
      };
    }

    if (account.authKind === 'cli_login') {
      return testLogin(adapter, deps, account, stage);
    }

    if (!credential) {
      return { ok: false, failure: 'auth', detail: 'no credential stored' };
    }

    if (account.authKind === 'oauth_token') {
      return testOauthToken(credential);
    }

    return testApiKey(adapter, deps.fetch ?? fetch, credential);
  };
