import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { claudeDefaultEffort, effortLevels } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';

import { accountHome } from './accounts.mjs';
import { claudeModelResolutions } from './claude/models.mjs';
import { KEY_CHECKS, KEY_CHECK_TIMEOUT_MS } from './constants.mjs';
/** @import { Settings } from '#config/types.d.ts' */
import { contextSize } from './model-context.mjs';
import modelLists from './model-lists.json' with { type: 'json' };

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Account} from '#services/types.d.ts' */

const { aliases, claude, openai } = modelLists;

/** @type {Record<string,string[]>} */
const builtins = {
  claude: [...aliases, ...claude],
  codex: openai,
  grok: modelLists.grok,
  copilot: [
    'auto',
    ...openai,
    ...claude.map(id => id.replace(/(\d)-(\d)$/, '$1.$2')),
    'gemini-3.1-pro',
    'gemini-3-flash',
    'gemini-2.5-pro',
    'gpt-4.1',
  ],
  perplexity: modelLists.perplexity,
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
/** @typedef {z.infer<typeof report> & {resolvedModel?:string}} Report */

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
 * @param {Report[]} reports - One result per eligible account, including misses
 * @returns {string|undefined} The common target, if every account knows it
 */
const agreedModel = reports => {
  const target = reports[0]?.resolvedModel;
  return reports.every(row => row.resolvedModel === target)
    ? target
    : undefined;
};

/**
 * @param {string} target - Full model id
 * @param {string} [display] - Provider name, sometimes just the family
 * @returns {string} A name that retains the version
 */
const modelLabel = (target, display) => {
  if (display && (!/\d/.test(target) || /\d/.test(display))) {
    return display;
  }
  return target
    .replace(/\[1m\]$/i, '')
    .replace(/(claude-\w+-\d+)-(\d+)\b/, '$1.$2')
    .replaceAll('-', ' ')
    .replaceAll(/\b\w/g, c => c.toUpperCase())
    .replace('Gpt', 'GPT');
};

/**
 * The readable name of a model Vespiary lists, without asking any account. A
 * dated, prefixed or dotted id is the listed model too.
 *
 * @param {string} name - Model id as a CLI gives it
 * @returns {{ id: string, label: string } | null} Its listed id and name, null
 * for an alias or a model that is not listed
 */
export const catalogueName = name => {
  const id = name
    .replace(/^(?:anthropic|openai)\//, '')
    .replace(/\[1m\]$/i, '')
    .replace(/-\d{8}$/, '')
    .replace(/^(claude-\w+-\d+)\.(\d+)$/, '$1-$2');
  const listed =
    id !== 'auto' &&
    !aliases.includes(id) &&
    Object.values(builtins).some(ids => ids.includes(id));

  return listed ? { id, label: modelLabel(id) } : null;
};

/**
 * @param {string} provider - Provider id
 * @param {string} name - Selectable id
 * @param {string} target - Resolved id
 * @param {Report|undefined} info - Account report
 * @returns {number|null} Reported window or published capacity
 */
const modelContext = (provider, name, target, info) =>
  info?.context_window ??
  info?.max_input_tokens ??
  contextSize(provider, name.endsWith('[1m]') ? name : target);

/**
 * Merge preferences, stable identifiers and account capabilities without
 * treating a failed or partial listing as an entitlement decision.
 * @param {string} provider - Provider id
 * @param {string[]} configured - Preferred and saved ids
 * @param {Report[]} reports - Provider responses
 * @param {boolean} [complete] - All enabled accounts gave complete lists
 * @returns {{ name: string;
 * label: string;
 * context: number | null;
 * resolvedModel?: string;
 * efforts: string[];
 * defaultEffort?: string;
 * disabledReason?: string;
 * }[]} Model entries annotated with availability and effort information.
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
    const resolvedModel = agreedModel(matches);
    const target = resolvedModel ?? name;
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
      ...(resolvedModel && { resolvedModel }),
      label: modelLabel(target, info?.display_name),
      context: modelContext(provider, name, target, info),
      efforts,
      ...(own ? { defaultEffort: own } : {}),
      ...(unavailable
        ? { disabledReason: 'Unavailable to the configured account(s)' }
        : {}),
    };
  });
};

/**
 * @param {{env:Record<string,string>}} settings - Claude settings
 * @returns {number} Effective window for an extended Claude id
 */
export const extendedContext = settings =>
  settings.env.CLAUDE_CODE_DISABLE_1M_CONTEXT === '1' ? 200000 : 1000000;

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
  const override = setsOwnEffort(provider, settings);
  for (const row of rows) {
    if (provider === 'claude' && row.context === 1000000) {
      row.context = extendedContext(settings);
    }
    if (override) {
      delete row.defaultEffort;
    }
  }
  return rows;
};

const TTL = 300_000;
/** @typedef {{models:Report[],complete:boolean,cliModel?:string}} Listing */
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
  const defaults = lists.map(models => ({
    id: 'default',
    resolvedModel: models?.get('default')?.resolvedModel,
  }));
  return {
    cliModel: agreedModel(defaults),
    complete: false,
    models: lists.flatMap(models =>
      aliases.map(id => {
        // Older lists report only the family even when the suffix is valid.
        const model = models?.get(id) ?? models?.get(id.replace(/\[1m\]$/, ''));
        return {
          id,
          resolvedModel: model?.resolvedModel,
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
  const claudeAccounts = enabled.length ? enabled : [undefined];
  const result =
    provider === 'claude'
      ? collectClaude(ctx, claudeAccounts)
      : collect(ctx, enabled);
  entries.set(scope, { key, at: Date.now(), result });
  return result;
};

/**
 * What a run of a provider gets when nobody chose a model or effort for it:
 * what the settings give, else what the CLI picked in the last such runs.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - Daemon services
 * @param {Settings} all - Every settings section
 * @param {string} id - The provider
 * @returns {Promise<{ model: string | null;
 * effort: "high" | "low" | "max" | "medium" | "xhigh" | null;
 * effortOverride: boolean;
 * swarm: { model: string | null;
 * effort: "high" | "low" | "max" | "medium" | "xhigh" | null;
 * } | null;
 * lastRuns: { accountId: string | null;
 * model: string;
 * }[];
 * }>} Defaults for the provider and any swarm configured to use it.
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
 * @param {Settings} all - Every settings section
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
