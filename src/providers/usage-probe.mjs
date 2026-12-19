import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';

import { CLAUDE_WINDOW_KINDS } from './constants.mjs';
import { codexRateLimitWindows } from './usage-windows.mjs';

/** @import {Account} from '#services/types.d.ts' */
/** @import {UsageWindow} from './types.d.ts' */

const endpoints = {
  claude: 'https://api.anthropic.com/api/oauth/usage',
  codex: 'https://chatgpt.com/backend-api/wham/usage',
  grok: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
  copilot: 'https://api.github.com/copilot_internal/user',
};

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
 * @param {number} now - Response time
 */
const retryDelay = (retry, now) => {
  if (!retry) {
    return 0;
  }
  return /^\d+$/.test(retry)
    ? Number(retry) * 1000
    : Date.parse(retry) - now || 0;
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
const quota = (provider, body) => {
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
 * @param {string} provider - Provider name
 * @param {unknown} body - JSON response
 * @param {number} [now] - Response time
 */
export const parseQuota = (provider, body, now = Date.now()) =>
  quota(provider, body).filter(({ resetsAt, windowMinutes, kind }) => {
    const limit = ['monthly', 'premium'].includes(kind)
      ? 31 * 1440
      : Math.min(windowMinutes ?? 8 * 1440, 8 * 1440);
    return (
      resetsAt !== null && resetsAt > now && resetsAt <= now + limit * MINUTE_MS
    );
  });

/**
 * Never return exception messages, response bodies or login data.
 * @param {string} name - Selected provider
 * @param {{access:string,headers?:Record<string,string>}} credentials - Resolved credential
 * @param {{request:typeof fetch,signal:AbortSignal,now:()=>number}} options - Transport, cancellation and clock
 */
export const probeUsage = async (
  name,
  { access, headers },
  { request, signal, now }
) => {
  let error = 'No readable private login';
  try {
    if (!access) {
      return { error };
    }
    const provider = z.enum(['claude', 'codex', 'copilot', 'grok']).parse(name);
    error = 'Usage request timed out or failed';
    const response = await request(endpoints[provider], {
      headers: {
        Authorization: `Bearer ${access}`,
        ...headers,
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
        retryMs: retryDelay(retry, now()),
      };
    }
    error = 'No usable quota in provider response';
    const body = await response.json();
    const windows = parseQuota(provider, body, now());
    return windows.length ? { windows } : { error };
  } catch {
    return { error };
  }
};
