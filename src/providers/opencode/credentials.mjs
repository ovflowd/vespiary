import { PROVIDER_KEY_ENV } from './constants.mjs';
import { modelProvider } from './models.mjs';

/** @import { AccountCredential } from '../types.d.ts' */

/**
 * The variable carrying an API key, which OpenCode picks by the model's
 * provider.
 *
 * @param {string} authKind - How the account authenticates
 * @param {string | null} secret - Its API key
 * @param {string | null} _home - Unused: OpenCode keeps one login per user
 * @param {string | null} [model] - The `provider/model` the run uses
 * @returns {Record<string, string>} The key variable, or nothing when none
 * applies
 */
export const opencodeCredentialEnv = (authKind, secret, _home, model) => {
  if (authKind !== 'api_key' || !secret) {
    return {};
  }

  const provider = modelProvider(model);
  const name = provider
    ? PROVIDER_KEY_ENV[/** @type {keyof typeof PROVIDER_KEY_ENV} */ (provider)]
    : undefined;

  return name ? { [name]: secret } : {};
};

/**
 * Why an API key cannot reach OpenCode for this model.
 *
 * @param {string} accountId - The account whose key would be dropped
 * @param {string | null} model - The `provider/model` the run uses
 * @returns {string} The error message
 */
const droppedKeyMessage = (accountId, model) => {
  const provider = modelProvider(model);
  if (!provider) {
    return (
      `OpenCode picks the API key variable by the model's provider: set a provider/model (for example ` +
      `anthropic/claude-sonnet-5) for account ${accountId}`
    );
  }

  const known = Object.keys(PROVIDER_KEY_ENV).join(', ');

  return (
    `OpenCode provider "${provider}" has no known API key variable, so account ${accountId} cannot pass its key ` +
    `(known providers: ${known}); use a --cli-login account (opencode auth login) for it`
  );
};

/**
 * The env carrying an API-key account's key. OpenCode picks the variable by
 * the model's provider, so a key with no model, or for a provider not in
 * `PROVIDER_KEY_ENV`, would be dropped without a word: refuse the run instead.
 *
 * @param {AccountCredential | null | undefined} account - The account the run
 * uses
 * @param {string | null} model - The `provider/model` the run uses
 * @returns {Record<string, string>} The key variable, or nothing for a login
 * account
 */
export const opencodeAccountEnv = (account, model) => {
  if (!account) {
    return {};
  }

  const env = opencodeCredentialEnv(
    account.authKind,
    account.secret,
    null,
    model
  );
  if (
    account.authKind !== 'api_key' ||
    !account.secret ||
    Object.keys(env).length > 0
  ) {
    return env;
  }

  throw new TypeError(droppedKeyMessage(account.id, model));
};
