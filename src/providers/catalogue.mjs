import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { claudeDefaultEffort, effortLevels } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';

import { accountHome } from './accounts.mjs';
import { claudeModelResolutions } from './claude/models.mjs';
import { KEY_CHECKS, KEY_CHECK_TIMEOUT_MS } from './constants.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Account} from '#services/types.d.ts' */

const claude = [
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-sonnet-4-5',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
];
const aliases = [
  'opus',
  'sonnet',
  'haiku',
  'fable',
  'best',
  'opusplan',
  'opus[1m]',
  'sonnet[1m]',
];
const openai = [
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-5.6-sol',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'gpt-5.2',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'gpt-5-codex',
  'gpt-5',
];
/** @type {Record<string,string[]>} */
const builtins = {
  claude: [...aliases, ...claude],
  codex: openai,
  grok: [
    'grok-4.3',
    'grok-4.20-reasoning',
    'grok-4-1-fast-reasoning',
    'grok-4-1-fast-non-reasoning',
    'grok-code-fast-1',
    'grok-4',
  ],
  copilot: [
    'auto',
    ...openai,
    ...claude.map(id => id.replace(/(\d)-(\d)$/, '$1.$2')),
    'gemini-3.1-pro',
    'gemini-3-flash',
    'gemini-2.5-pro',
    'gpt-4.1',
  ],
  perplexity: [
    'sonar',
    'sonar-pro',
    'sonar-reasoning-pro',
    'sonar-deep-research',
  ],
  opencode: [
    ...openai.map(id => `openai/${id}`),
    ...claude.map(id => `anthropic/${id}`),
  ],
};

const report = z.object({
  id: modelId,
  display_name: z.string().max(200).optional(),
  context_window: z.number().positive().optional(),
  max_input_tokens: z.number().positive().optional(),
  available: z.boolean().optional(),
  disabled: z.boolean().optional(),
  default_effort: z.unknown().optional(),
  supported_efforts: z.array(z.string()).optional(),
});
/** @typedef {z.infer<typeof report>} Report */

/**
 * @param {string} name - Model id
 * @returns {number|null} Documented context size where known
 */
const contextSize = name => {
  if (/\[1m\]|^claude-(opus-(4-[78]|5)|sonnet-5|fable)/.test(name)) {
    return 1000000;
  }
  if (/^claude-.*-4-/.test(name)) {
    return 200000;
  }
  return /^gpt-5\.[45]$/.test(name) ? 1050000 : null;
};

/**
 * The effort a model runs at when nothing sets one: Claude Code's documented
 * level, or the one Codex's model list reports, if its accounts agree.
 * @param {string} provider - Provider id
 * @param {string} name - Model id
 * @param {Report[]} matches - What accounts report of the model
 * @returns {string|null} Null when it cannot be told
 */
const cliEffort = (provider, name, matches) => {
  if (provider === 'claude') {
    const versioned = claudeDefaultEffort(name);
    if (versioned) {
      return versioned;
    }
    const levels = new Set(matches.map(item => item.default_effort));
    const [level] = levels;
    return levels.size === 1 && typeof level === 'string' ? level : null;
  }
  const told = new Set(
    matches.flatMap(item =>
      typeof item.default_effort === 'string' ? [item.default_effort] : []
    )
  );
  return provider === 'codex' && told.size === 1 ? [...told][0] : null;
};

/** What in a provider's settings sets the effort of every run by itself. */
const EFFORT_OVERRIDES = {
  claude: /^(?:--effort$|--effort=)/u,
  codex: /model_reasoning_effort/u,
};

/**
 * @param {string} provider - Provider id
 * @param {{extraArgs:string[],env:Record<string,string>}} settings - Its settings
 * @returns {boolean} Whether they replace the CLI's own default level
 */
const setsOwnEffort = (provider, { extraArgs, env }) => {
  const flag =
    EFFORT_OVERRIDES[/** @type {keyof typeof EFFORT_OVERRIDES} */ (provider)];
  return (
    (provider === 'claude' && Boolean(env.CLAUDE_CODE_EFFORT_LEVEL)) ||
    Boolean(flag && extraArgs.some(arg => flag.test(arg)))
  );
};

/**
 * Merge preferences, stable identifiers and account capabilities without
 * treating a failed or partial listing as an entitlement decision.
 * @param {string} provider - Provider id
 * @param {string[]} configured - Preferred and saved ids
 * @param {Report[]} reports - Provider responses
 * @param {boolean} [complete] - All enabled accounts gave complete lists
 */
export const catalogue = (provider, configured, reports, complete = false) => {
  const ids = new Set([
    ...configured,
    ...(builtins[provider] ?? []),
    ...reports.map(item => item.id),
  ]);
  return [...ids].map(name => {
    const matches = reports.filter(item => item.id === name);
    const allowed = matches.find(
      item => item.available !== false && !item.disabled
    );
    const info = allowed ?? matches[0];
    const unavailable =
      !allowed && (matches.length || (complete && !aliases.includes(name)));
    const label = name
      .replace(/(\d)-(\d)$/, '$1.$2')
      .replaceAll('-', ' ')
      .replaceAll(/\b\w/g, c => c.toUpperCase())
      .replace('Gpt', 'GPT');
    const context =
      info?.context_window ?? info?.max_input_tokens ?? contextSize(name);
    const efforts = effortLevels(provider, name).filter(level =>
      matches.every(
        item =>
          !item.supported_efforts || item.supported_efforts.includes(level)
      )
    );
    const level = cliEffort(provider, name, matches);
    const own = level && efforts.includes(level) ? level : null;
    return {
      name,
      label: info?.display_name || label,
      context,
      efforts,
      ...(own ? { defaultEffort: own } : {}),
      ...(unavailable
        ? { disabledReason: 'Unavailable to the configured account(s)' }
        : {}),
    };
  });
};

/**
 * The catalogue as its provider's settings let it run: a level they set on
 * every run is not the CLI's default any more.
 *
 * @param {string} provider - Provider id
 * @param {{extraArgs:string[],env:Record<string,string>}} settings - Its settings
 * @param {string[]} configured - Preferred and saved ids
 * @param {{models:Report[],complete:boolean}} listing - Provider responses
 * @returns {ReturnType<typeof catalogue>} Without levels the CLI never picks
 */
export const configuredCatalogue = (
  provider,
  settings,
  configured,
  listing
) => {
  const { models, complete } = listing;
  const rows = catalogue(provider, configured, models, complete);
  return setsOwnEffort(provider, settings)
    ? rows.map(({ defaultEffort: _defaultEffort, ...row }) => row)
    : rows;
};

const TTL = 300_000;
/** @typedef {{models:Report[],complete:boolean}} Listing */
const cache = new WeakMap();
/**
 * Read only model metadata from the CLI cache or the provider's fixed API.
 * @param {ModuleContext} ctx - Daemon
 * @param {Account} account - Enabled account
 * @returns {Promise<Listing>} Known models
 */
const discover = async (ctx, account) => {
  const { provider, authKind, id } = account;
  if (provider === 'codex' && authKind === 'cli_login') {
    const raw = await readFile(
      join(accountHome(ctx.paths.home, id), 'models_cache.json'),
      'utf8'
    );
    const data = z
      .object({
        models: z.array(
          z.object({
            slug: modelId,
            display_name: z.string().optional(),
            context_window: z.number().optional(),
            visibility: z.string().optional(),
            default_reasoning_level: z.unknown().optional(),
          })
        ),
      })
      .parse(JSON.parse(raw));
    return {
      complete: false,
      models: data.models.map(item =>
        report.parse({
          ...item,
          id: item.slug,
          disabled: item.visibility === 'hide',
          default_effort: item.default_reasoning_level,
        })
      ),
    };
  }
  const check = KEY_CHECKS[provider];
  if (check && authKind === 'api_key' && check.url.endsWith('/models')) {
    const key = await ctx.services.accounts.credential(id);
    if (key) {
      const response = await fetch(check.url, {
        headers: check.headers(key),
        redirect: 'error',
        signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
      });
      if (response.ok) {
        const body = await response.json();
        const data = z
          .object({ data: z.array(report), has_more: z.boolean().optional() })
          .parse(body);
        return {
          complete: !data.has_more && data.data.length > 0,
          models: data.data,
        };
      }
      await response.body?.cancel();
    }
  }
  return { models: [], complete: false };
};

/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Account[]} enabled - Accounts whose models can be selected
 * @returns {Promise<Listing>} Combined capabilities
 */
const collect = async (ctx, enabled) => {
  const lists = await Promise.all(
    enabled.map(async account => {
      try {
        const listing = await discover(ctx, account);
        return listing;
      } catch {
        return { models: [], complete: false };
      }
    })
  );
  return {
    models: lists.flatMap(list => list.models),
    complete: lists.length > 0 && lists.every(list => list.complete),
  };
};

/**
 * Include a report of unknown effort for each account whose CLI cannot resolve an alias.
 * @param {ModuleContext} ctx - Daemon
 * @param {(Account|undefined)[]} accounts - Eligible accounts, or node login
 * @returns {Promise<Listing>} Alias reports from every eligible account
 */
const collectClaude = async (ctx, accounts) => {
  const lists = await Promise.all(
    accounts.map(async account => {
      try {
        return await claudeModelResolutions(ctx, account);
      } catch {
        return null;
      }
    })
  );
  return {
    complete: false,
    models: lists.flatMap(models =>
      aliases.map(id => {
        const model = models?.get(id);
        return {
          id,
          default_effort: claudeDefaultEffort(model?.resolvedModel ?? ''),
          supported_efforts: model?.supportedEffortLevels,
        };
      })
    ),
  };
};

/**
 * Cache per daemon and account set. A changed key invalidates the listing.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} provider - Adapter id
 * @param {boolean} refresh - Admin requested a refresh
 * @param {string} [accountId] - Pinned account
 * @returns {Promise<Listing>} Union of enabled account reports
 */
export const discoverModels = async (
  ctx,
  provider,
  refresh,
  accountId = ''
) => {
  const accounts = await ctx.services.accounts.list({
    provider,
    enabled: true,
  });
  const enabled = accountId
    ? accounts.filter(account => account.id === accountId)
    : accounts;
  if (accountId && !enabled.length) {
    return { complete: false, models: [] };
  }
  const key = JSON.stringify(
    enabled.map(a => [a.id, a.secret.fingerprint, a.authKind])
  );
  const entries = cache.get(ctx) ?? new Map();
  cache.set(ctx, entries);
  const scope = JSON.stringify([provider, accountId]);
  const old = entries.get(scope);
  if (!refresh && old?.key === key && Date.now() - old.at < TTL) {
    return old.result;
  }
  const result =
    provider === 'claude'
      ? collectClaude(ctx, enabled.length ? enabled : [undefined])
      : collect(ctx, enabled);
  entries.set(scope, { key, at: Date.now(), result });
  return result;
};

/**
 * What a run of a provider gets when nobody chose a model or effort for it:
 * what the settings give, else what the CLI picked in the last such runs.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - Daemon services
 * @param {import('#config/types.d.ts').Settings} all - Every settings section
 * @param {string} id - The provider
 */
export const modelDefaults = async ({ services }, { providers, swarm }, id) => {
  const settings = providers[/** @type {keyof typeof providers} */ (id)];
  const runs = await services.usage.defaultRuns(id);

  return {
    model: 'model' in settings ? settings.model : null,
    effort: ('defaultEffort' in settings && settings.defaultEffort) || null,
    effortOverride: setsOwnEffort(id, settings),
    swarm:
      swarm.provider === id
        ? { model: swarm.model, effort: swarm.effort ?? null }
        : null,
    lastRuns: runs.map(({ accountId, model }) => ({ accountId, model })),
  };
};

/**
 * @param {import('#config/types.d.ts').Settings} all - Every settings section
 * @param {string} id - Provider
 * @returns {string[]} Preferred models and models saved for this provider
 */
export const preferredAndSavedModels = (all, id) => {
  const settings =
    all.providers[/** @type {keyof typeof all.providers} */ (id)];
  const known = new Set(settings.preferredModels);
  if ('model' in settings && settings.model) {
    known.add(settings.model);
  }
  for (const role of [all.swarm, all.orchestrator]) {
    if (role.provider === id && role.model) {
      known.add(role.model);
    }
  }
  return [...known];
};
