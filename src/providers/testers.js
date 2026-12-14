import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { minimalEnv } from "../core/process.js";

/** @import { AccountCredential, ProviderAdapter } from './types.js' */
/** @import { Account, AccountsService } from '../services/accounts.js' */

/**
 * Per-account config directory for CLIs that keep their login in a home directory (CODEX_HOME, GROK_HOME,
 * CLAUDE_CONFIG_DIR). `vespiary accounts add <provider> --cli-login` points the CLI's login at it.
 * @param {string} vespiaryHome
 * @param {string} accountId
 */
export function accountHome(vespiaryHome, accountId) {
  if (!/^[a-z]+_[0-9a-z]+$/.test(accountId)) throw new TypeError(`unsafe account id ${JSON.stringify(accountId)}`);
  return join(vespiaryHome, "accounts", accountId);
}

/**
 * What a provider build needs of a picked account: its credential (null for cli_login) and its home, created 0700.
 * @param {AccountsService} accounts
 * @param {string} vespiaryHome
 * @param {Account} account
 * @returns {Promise<AccountCredential>}
 */
export async function accountCredential(accounts, vespiaryHome, account) {
  const secret = await accounts.credential(account.id);
  const home = accountHome(vespiaryHome, account.id);
  await mkdir(home, { recursive: true, mode: 0o700 });
  return { id: account.id, authKind: account.authKind, secret, home };
}

/**
 * Model-list endpoints: cheap, authenticated, and they spend no tokens.
 * @type {Record<string, { url: string, headers: (key: string) => Record<string, string> }>}
 */
export const KEY_CHECKS = {
  claude: {
    url: "https://api.anthropic.com/v1/models",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  codex: { url: "https://api.openai.com/v1/models", headers: (key) => ({ authorization: `Bearer ${key}` }) },
  grok: { url: "https://api.x.ai/v1/models", headers: (key) => ({ authorization: `Bearer ${key}` }) },
  perplexity: { url: "https://api.perplexity.ai/v1/models", headers: (key) => ({ authorization: `Bearer ${key}` }) },
};

/**
 * @typedef {object} TesterDeps
 * @property {typeof fetch} [fetch]
 * @property {string} home                                  VESPIARY_HOME
 * @property {() => Promise<Record<string, any>>} providers  current `providers` settings section
 * @property {NodeJS.ProcessEnv} [env]
 */

/**
 * The account tester the accounts service calls for `POST /accounts/:id/test`.
 * @param {ProviderAdapter} adapter
 * @param {TesterDeps} deps
 * @returns {(account: Account, credential: string | null) => Promise<{ ok: boolean, detail?: string }>}
 */
export function createAccountTester(adapter, deps) {
  const doFetch = deps.fetch ?? fetch;
  return async (account, credential) => {
    if (account.authKind === "cli_login") {
      const providers = await deps.providers();
      const home = accountHome(deps.home, account.id);
      const env = { ...minimalEnv(deps.env ?? process.env), ...adapter.credentialEnvFor("cli_login", null, home) };
      const result = await adapter.detect({ settings: providers[adapter.id], allProviders: providers, env });
      if (!result.installed) return { ok: false, detail: result.detail ?? `${adapter.label} CLI is not installed` };
      if (result.authenticated === false) {
        const vars = Object.entries(adapter.credentialEnvFor("cli_login", null, home))
          .map(([name, value]) => `${name}=${value}`)
          .join(" ");
        return { ok: false, detail: `not logged in: run the CLI's login with ${vars || "its default home"}` };
      }
      return {
        ok: true,
        detail: result.authenticated
          ? "logged in"
          : `${adapter.label} is installed; it does not report its login state`,
      };
    }
    if (!credential) return { ok: false, detail: "no credential stored" };
    if (account.authKind === "oauth_token") {
      return credential.startsWith("sk-ant-oat")
        ? { ok: true, detail: "looks like a Claude Code OAuth token (verified on first use)" }
        : { ok: false, detail: "not a Claude Code OAuth token (create one with `claude setup-token`)" };
    }
    const check = KEY_CHECKS[adapter.id];
    if (!check) return { ok: true, detail: "stored; this provider's keys are verified when a job runs" };
    try {
      const response = await doFetch(check.url, {
        headers: check.headers(credential),
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      if (response.ok) return { ok: true, detail: "key accepted" };
      if (response.status === 401 || response.status === 403) {
        return { ok: false, detail: `key rejected (HTTP ${response.status})` };
      }
      return { ok: false, detail: `unexpected HTTP ${response.status} from ${new URL(check.url).host}` };
    } catch (error) {
      return {
        ok: false,
        detail: `could not reach ${new URL(check.url).host}: ${/** @type {Error} */ (error).message}`,
      };
    }
  };
}
