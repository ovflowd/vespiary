import { z } from 'zod';

import { MAX_CONCURRENT_JOBS, MAX_JOB_ATTEMPTS } from '../constants.mjs';
import { effort, validEffort } from '../effort.mjs';
import {
  envMap,
  extraArgs,
  modelId,
  nonNegativeInt,
  origin,
  positiveInt,
  providerId,
} from '../fields.mjs';
import { isPlainObject } from '../utils.mjs';

/** The id of the orchestrator configured by the section's own fields. */
export const MAIN_ORCHESTRATOR = 'main';

/** The most extra orchestrators one instance runs. */
const MAX_ORCHESTRATORS = 16;

/** An orchestrator id: short, lowercase, usable in a tmux session name. */
export const orchestratorId = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,23}$/,
    'a lowercase letter, then up to 23 lowercase letters, digits or dashes'
  );

/**
 * One more orchestrator besides `main`, each with its own provider, account
 * and session; the prompt, guard and routing are shared.
 */
export const orchestratorInstanceSchema = z
  .strictObject({
    id: orchestratorId.refine(id => id !== MAIN_ORCHESTRATOR, {
      message: `"${MAIN_ORCHESTRATOR}" is reserved for the default orchestrator`,
    }),
    provider: providerId.default('claude'),
    effort,
    model: modelId.nullable().default(null),
    account: z.string().min(1).nullable().default(null),
    mode: z.enum(['tmux', 'headless']).default('tmux'),
    enabled: z.boolean().default(true),
  })
  .refine(validEffort, 'Unsupported orchestrator effort');

export const orchestratorSchema = z
  .strictObject({
    provider: providerId.default('claude'),
    effort,
    model: modelId.nullable().default(null),
    account: z.string().min(1).nullable().default(null),
    mode: z.enum(['tmux', 'headless']).default('tmux'),
    enabled: z.boolean().default(true),
    promptAppend: z.string().max(20_000).default(''),
    // Vespiary's status line in a Claude Code TUI session, which records its
    // usage windows; off leaves the owner's own status line there.
    statusLine: z.boolean().default(true),
    guard: z
      .strictObject({
        nudgeAfterIdleSec: positiveInt.default(300),
        nudgeCooldownSec: positiveInt.default(900),
        restartAfterIdleSec: positiveInt.default(2100),
        restartMinIntervalSec: positiveInt.default(3600),
        heartbeatAfterMin: z
          .array(positiveInt)
          .max(16)
          .default([30, 60, 120, 240]),
        usageLimitAlert: z.boolean().default(true),
      })
      .prefault({}),
    instances: z
      .array(orchestratorInstanceSchema)
      .max(MAX_ORCHESTRATORS)
      .default([])
      .refine(
        list => new Set(list.map(item => item.id)).size === list.length,
        'orchestrator ids must be unique'
      ),
    routing: z.enum(['least-loaded', 'round-robin']).default('least-loaded'),
  })
  .refine(validEffort, 'Unsupported orchestrator effort')
  .prefault({});

export const swarmSchema = z
  .strictObject({
    memoryTokens: z.number().int().min(0).max(16000).default(1500),
    memoryEmbeddingModel: modelId.nullable().default('nomic-embed-text:v1.5'),
    memorySuggestionModels: z
      .record(z.string().min(1).max(128), modelId)
      .default({}),
    provider: providerId.default('codex'),
    effort,
    nodeModels: z
      .array(
        z
          .strictObject({
            nodeId: z.string().min(1),
            provider: providerId,
            model: modelId.nullish(),
            effort,
          })
          .refine(validEffort, 'Unsupported node effort')
      )
      .optional(),
    fallbackEfforts: z
      .record(z.string().min(1).max(220), effort)
      .refine(
        values =>
          Object.entries(values).every(([target, level]) => {
            const [provider, ...parts] = target.split(':');
            return (
              providerId.safeParse(provider).success &&
              validEffort({ provider, model: parts.join(':'), effort: level })
            );
          }),
        'Unsupported fallback effort'
      )
      .optional(),
    model: modelId.nullable().default(null),
    fallbacks: z
      .array(
        z
          .string()
          .min(1)
          .max(220)
          .refine(spec => {
            const [id, ...model] = spec.split(':');
            return (
              providerId.safeParse(id).success &&
              (!model.length || modelId.safeParse(model.join(':')).success)
            );
          }, 'Expected provider or provider:model')
      )
      .default([]),
    maxConcurrentJobs: nonNegativeInt.max(MAX_CONCURRENT_JOBS).default(3),
    maxAttempts: positiveInt.max(MAX_JOB_ATTEMPTS).default(3),
    defaultMode: z.enum(['rw', 'ro']).default('rw'),
    jobTimeoutMin: positiveInt.max(7 * 24 * 60).default(240),
    review: z
      .strictObject({
        enabled: z.boolean().default(true),
        provider: providerId.nullable().default(null),
        maxRounds: positiveInt.max(20).default(5),
      })
      .prefault({}),
  })
  .refine(validEffort, 'Unsupported swarm effort')
  .prefault({});

const providerCommon = {
  preferredModels: z.array(modelId).default([]),
  enabled: z.boolean().default(true),
  extraArgs,
  env: envMap,
};

/**
 * A runtime serving a model on the node, driven through OpenCode. One GPU
 * serves one generation at a time well, so each node runs one job of it at
 * once unless `maxConcurrentJobs` says more.
 */
const localCommon = {
  ...providerCommon,
  model: modelId.nullable().default(null),
  maxConcurrentJobs: positiveInt.max(MAX_CONCURRENT_JOBS).default(1),
};

/**
 * Whether an argument bypasses Grok's command rules.
 *
 * @param {string} arg - One CLI argument
 * @returns {boolean} True for a legacy approval override
 */
const isGrokOverride = arg =>
  /^--always-approve(?:=|$)|^(?:--permission-mode=)?bypassPermissions$/.test(
    arg
  );

export const providersSchema = z
  .strictObject({
    claude: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default('claude'),
        permissionMode: z
          .enum([
            'auto',
            'default',
            'acceptEdits',
            'plan',
            'dontAsk',
            'bypassPermissions',
          ])
          .default('auto'),
      })
      .prefault({}),
    codex: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default('codex'),
        sandbox: z
          .enum(['read-only', 'workspace-write', 'danger-full-access'])
          .default('workspace-write'),
        networkAccess: z.boolean().default(true),
      })
      .prefault({}),
    opencode: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default('opencode'),
      })
      .prefault({}),
    grok: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default('grok'),
        allowRules: z
          .array(
            z
              .string()
              .max(2048)
              .regex(
                /^Bash\([^()\p{Cc}]+\)$/u,
                'Use a Grok command rule such as Bash(cargo test)'
              )
          )
          .max(128)
          .default([]),
        extraArgs: extraArgs.refine(
          args => !args.some(isGrokOverride),
          'Use allowRules to approve specific commands'
        ),
        via: z.enum(['auto', 'cli', 'opencode']).default('auto'),
        model: modelId.nullable().default(null),
      })
      .prefault({}),
    copilot: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default('copilot'),
        model: modelId.nullable().default(null),
      })
      .prefault({}),
    perplexity: z
      .strictObject({
        ...providerCommon,
        model: modelId.default('sonar-pro'),
      })
      .prefault({}),
    ollama: z
      .strictObject({
        ...localCommon,
        command: z.string().min(1).default('ollama'),
        url: origin.default('http://127.0.0.1:11434'),
      })
      .prefault({}),
    mlx: z
      .strictObject({
        ...localCommon,
        command: z.string().min(1).default('mlx_lm.server'),
        url: origin.default('http://127.0.0.1:8080'),
      })
      .prefault({}),
  })
  .prefault({});

let warnedGrokOverride = false;

/** Strip obsolete approvals only from stored rows, before section validation. */
export const storedProviders = z.preprocess(value => {
  if (!isPlainObject(value) || !isPlainObject(value.grok)) {
    return value;
  }
  const args = value.grok.extraArgs;
  if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
    return value;
  }
  const filtered = args.filter(
    (arg, i) =>
      !isGrokOverride(arg) &&
      !(arg === '--permission-mode' && args[i + 1] === 'bypassPermissions')
  );
  if (filtered.length === args.length) {
    return value;
  }

  if (!warnedGrokOverride) {
    warnedGrokOverride = true;
    process.emitWarning(
      'Ignoring legacy approval overrides in providers.grok.extraArgs. Use providers.grok.allowRules to approve specific commands.'
    );
  }
  return { ...value, grok: { ...value.grok, extraArgs: filtered } };
}, providersSchema);
