import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { z } from 'zod';

import { readTextFile } from '#core/fs.mjs';

import { accountHome } from './accounts.mjs';
import { CLAUDE_WINDOW_KINDS } from './constants.mjs';
import { parseState, stagedLogin } from './copilot/login.mjs';
import { codexRateLimitWindows } from './usage-windows.mjs';

/** @import {Account} from '#services/types.d.ts' */
/** @import {UsageWindow} from './types.d.ts' */

const endpoints = {
  claude: 'https://api.anthropic.com/api/oauth/usage',
  codex: 'https://chatgpt.com/backend-api/wham/usage',
  grok: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
  copilot: 'https://api.github.com/copilot_internal/user',
};
const token = z.string().trim().min(1);
const percent = z.number().min(0).max(1000);
const slot = z.object({
  used_percent: percent,
  limit_window_seconds: z.number().int().positive(),
  reset_at: z.number().int().positive(),
});

/**
 * Which subscriptions expose a read-only quota.
 * @param {Account} account - Account metadata
 */
export const canProbe = ({ provider, authKind }) =>
  provider === 'copilot' ||
  (provider === 'claude' && authKind !== 'api_key') ||
  (['codex', 'grok'].includes(provider) && authKind === 'cli_login');

/**
 * Read only the selected account's local login, never a global keychain.
 * @param {string} root - Daemon home
 * @param {Account} account - Selected account
 * @returns {Promise<{access:string,headers?:Record<string,string>}>} Request credentials
 */
const login = async (root, account) => {
  const home = accountHome(root, account.id);
  const actual = await realpath(home);
  if (actual !== resolve(home)) {
    return { access: '' };
  }
  const file =
    new Map([
      ['claude', '.credentials.json'],
      ['codex', 'auth.json'],
      ['grok', 'auth.json'],
    ]).get(account.provider) ?? 'config.json';
  const text = await readTextFile(join(home, file));
  const state = parseState(text);
  if (account.provider === 'claude') {
    const data = z.object({ accessToken: token }).parse(state.claudeAiOauth);
    return { access: data.accessToken };
  }
  if (account.provider === 'codex') {
    const data = z
      .object({ access_token: token, account_id: token.optional() })
      .parse(state.tokens);
    return {
      access: data.access_token,
      headers: data.account_id
        ? { 'ChatGPT-Account-Id': data.account_id }
        : undefined,
    };
  }
  if (account.provider === 'grok') {
    // Only the production CLI's own OAuth scope, never a custom issuer.
    const scope = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
    const data = z
      .object({
        key: token,
        auth_mode: z.literal('oidc'),
        user_id: token,
        principal_type: z
          .string()
          .nullish()
          .refine(value => value !== 'Team'),
      })
      .parse(state[scope]);
    return {
      access: data.key,
      headers: { 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-userid': data.user_id },
    };
  }
  const {
    loggedInUsers: [user],
    authTokens,
  } = stagedLogin.parse(state);
  return {
    access: authTokens[`${user.host}:${user.login}:github`]?.token ?? '',
  };
};

/**
 * Map the ChatGPT response to Codex session slot names.
 * @param {unknown} limitsData - Account limits
 */
const codexQuota = limitsData => {
  const limits = z
    .object({
      primary_window: slot.nullish(),
      secondary_window: slot.nullish(),
    })
    .parse(limitsData);
  const slots = Object.fromEntries(
    ['primary', 'secondary'].map(name => {
      const value =
        name === 'primary' ? limits.primary_window : limits.secondary_window;
      return [
        name,
        value && {
          used_percent: value.used_percent,
          window_minutes: value.limit_window_seconds / 60,
          resets_at: value.reset_at,
        },
      ];
    })
  );
  return codexRateLimitWindows(slots, 0);
};

/**
 * Read a delay in seconds or an HTTP date.
 * @param {string|null} retry - Retry-After header
 */
const retryDelay = retry => {
  if (!retry) {
    return 0;
  }
  return /^\d+$/.test(retry)
    ? Number(retry) * 1000
    : Date.parse(retry) - Date.now() || 0;
};

/**
 * Grok Build reports the current allowance separately from payment history.
 * @param {unknown} config - Current credits configuration
 * @returns {UsageWindow[]} Weekly or monthly allowance
 */
const grokQuota = config => {
  const { creditUsagePercent, currentPeriod } = z
    .object({
      creditUsagePercent: percent,
      currentPeriod: z.object({
        type: z.enum(['USAGE_PERIOD_TYPE_WEEKLY', 'USAGE_PERIOD_TYPE_MONTHLY']),
        end: z.string().transform(Date.parse).pipe(z.number().positive()),
      }),
    })
    .parse(config);
  const weekly = currentPeriod.type === 'USAGE_PERIOD_TYPE_WEEKLY';
  return [
    {
      kind: weekly ? 'weekly' : 'monthly',
      usedPercent: creditUsagePercent,
      windowMinutes: weekly ? 10080 : null,
      resetsAt: currentPeriod.end,
    },
  ];
};

/**
 * Convert actual provider measurements only. Empty or unlimited quotas
 * never imply zero usage.
 * @param {string} provider - Provider name
 * @param {unknown} body - JSON response
 * @returns {UsageWindow[]} Reported limits
 */
export const parseQuota = (provider, body) => {
  const data = z.looseObject({}).parse(body);
  if (provider === 'codex') {
    return codexQuota(data.rate_limit);
  }
  if (provider === 'grok') {
    return grokQuota(data.config);
  }
  if (provider === 'copilot') {
    const { premium_interactions: q } = z
      .object({
        premium_interactions: z.object({
          unlimited: z.boolean(),
          percent_remaining: percent.max(100),
        }),
      })
      .parse(data.quota_snapshots);
    const reset = z
      .string()
      .transform(Date.parse)
      .pipe(z.number().positive())
      .parse(data.quota_reset_date_utc ?? data.quota_reset_date);
    return q.unlimited
      ? []
      : [
          {
            kind: 'premium',
            usedPercent: 100 - q.percent_remaining,
            resetsAt: reset,
            windowMinutes: null,
          },
        ];
  }
  return Object.entries(CLAUDE_WINDOW_KINDS).flatMap(
    ([key, { kind, minutes }]) => {
      if (data[key] === null || data[key] === undefined) {
        return [];
      }
      const value = z
        .object({
          utilization: percent,
          resets_at: z
            .string()
            .transform(Date.parse)
            .pipe(z.number().positive())
            .nullable(),
        })
        .parse(data[key]);
      return [
        {
          kind,
          windowMinutes: minutes,
          usedPercent: value.utilization,
          resetsAt: value.resets_at,
        },
      ];
    }
  );
};

/**
 * Never return exception messages, response bodies or login data.
 * @param {string} root - Daemon home
 * @param {Account} account - Selected account
 * @param {string|null} secret - Stored credential
 * @param {{request:typeof fetch,signal:AbortSignal}} options - Transport and cancellation
 */
export const probeUsage = async (
  root,
  account,
  secret,
  { request, signal }
) => {
  let error = 'No readable private login';
  try {
    let credentials;
    if (account.authKind === 'cli_login') {
      credentials = await login(root, account);
    }
    const access = credentials ? credentials.access : secret;

    if (!access) {
      return { error };
    }
    const provider = z
      .enum(['claude', 'codex', 'copilot', 'grok'])
      .parse(account.provider);
    error = 'Usage request timed out or failed';
    const response = await request(endpoints[provider], {
      headers: {
        Authorization: `Bearer ${access}`,
        ...credentials?.headers,
        ...(provider === 'claude' && { 'anthropic-beta': 'oauth-2025-04-20' }),
        ...(provider === 'copilot' && {
          'X-GitHub-Api-Version': '2025-05-01',
          'User-Agent': 'Vespiary',
        }),
      },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      const retry = response.headers.get('retry-after');
      await response.body?.cancel();
      return {
        error: `Usage request failed (HTTP ${response.status})`,
        retryMs: retryDelay(retry),
      };
    }
    error = 'No usable quota in provider response';
    const body = await response.json();
    const windows = parseQuota(provider, body);
    return windows.length ? { windows } : { error };
  } catch {
    return { error };
  }
};
