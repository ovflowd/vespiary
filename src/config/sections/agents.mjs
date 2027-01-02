import { z } from 'zod';

import {
  LOCAL_PROVIDER_IDS,
  MAX_CONCURRENT_JOBS,
  MAX_EXTEND_ROUNDS,
  MAX_JOB_ATTEMPTS,
  MAX_REVIEW_ROUNDS,
} from '../constants.mjs';
import { commonEfforts, effort, efforts, validEffort } from '../effort.mjs';
import {
  accountProviderId,
  envMap,
  extraArgs,
  modelId,
  nonNegativeInt,
  origin,
  positiveInt,
  providerId,
} from '../fields.mjs';
import { grokExtraArgs } from '../grok-args.mjs';
import { isPlainObject } from '../plain-object.mjs';
import { memoryPoolSchema } from './capacity.mjs';
import { repairModels } from './merge-queue.mjs';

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
 * The providers an orchestrator moves to during an outage, in order. Unset or
 * empty stays put.
 */
export const orchestratorFallbacks = z
  .array(
    providerId.refine(
      id => accountProviderId.safeParse(id).success,
      'an orchestrator moves only to providers with accounts'
    )
  )
  .nullish();

/** Settings shared by the default orchestrator and each instance. */
const orchestratorFields = {
  provider: providerId.default('claude'),
  fallbacks: orchestratorFallbacks,
  effort,
  model: modelId.nullable().default(null),
  account: z.string().min(1).nullable().default(null),
  accountFailover: z.boolean().optional(),
  mode: z.enum(['tmux', 'headless']).default('tmux'),
  enabled: z.boolean().default(true),
};

/**
 * One more orchestrator besides `main`, each with its own provider, account
 * and session; the prompt, guard and routing are shared.
 */
export const orchestratorInstanceSchema = z
  .strictObject({
    id: orchestratorId.refine(id => id !== MAIN_ORCHESTRATOR, {
      message: `"${MAIN_ORCHESTRATOR}" is reserved for the default orchestrator`,
    }),
    ...orchestratorFields,
  })
  .refine(validEffort, 'Unsupported orchestrator effort');

export const orchestratorSchema = z
  .strictObject({
    ...orchestratorFields,
    promptAppend: z.string().max(20_000).default(''),
    // Vespiary's status line in a Claude Code TUI session, which records its
    // usage windows; off leaves the owner's own status line there.
    statusLine: z.boolean().default(true),
    console: z
      .strictObject({
        resizeToFitViewer: z.boolean().default(true),
        defaultSize: z
          .strictObject({
            columns: z.number().int().min(80).max(240).default(160),
            rows: z.number().int().min(24).max(80).default(50),
          })
          .prefault({}),
      })
      .prefault({}),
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

export const spawnPolicy = z.strictObject({
  enabled: z.boolean().default(true),
  requireApproval: z.boolean().default(true),
  parkOnFailure: z.boolean().default(false),
  maxPerJob: z.number().int().min(0).max(100).default(5),
  maxDepth: z.number().int().min(0).max(20).default(3),
  maxPerProject: z.number().int().nonnegative().default(100),
  perMinute: z.number().int().nonnegative().default(10),
});
/**
 * Minutes a job may neither write output nor use the processor before it is
 * stopped and tried again. Zero never stops one for that.
 */
export const stallTimeoutMin = nonNegativeInt.max(7 * 24 * 60);
export const swarmSchema = z
  .strictObject({
    mergeQueue: z
      .strictObject({ repair: z.strictObject({ models: repairModels }) })
      .optional(),
    memory: memoryPoolSchema,
    spawn: spawnPolicy.prefault({}),
    memoryTokens: z.number().int().min(0).max(16000).default(1500),
    memoryEmbeddingModel: modelId.nullable().default('nomic-embed-text:v1.5'),
    memorySuggestionModels: z
      .record(z.string().min(1).max(128), modelId)
      .default({}),
    provider: providerId.default('codex'),
    account: z.string().min(1).nullish(),
    accountFailover: z.boolean().optional(),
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
    stallTimeoutMin: stallTimeoutMin.default(45),
    parkedRetryHours: nonNegativeInt.max(720).default(6),
    review: z
      .strictObject({
        enabled: z.boolean().default(true),
        provider: providerId.nullable().default(null),
        account: z.string().min(1).nullish(),
        accountFailover: z.boolean().optional(),
        paused: z.boolean().default(false),
        maxRounds: positiveInt.max(MAX_REVIEW_ROUNDS).default(7),
        autoExtend: z.boolean().default(true),
        autoExtendRounds: positiveInt.max(MAX_EXTEND_ROUNDS).default(3),
        maxTotalRounds: positiveInt.max(MAX_REVIEW_ROUNDS).default(12),
        convergence: z.enum(['strict', 'converge']).default('converge'),
        autoShipWhenTriaged: z.boolean().default(false),
        autoCleanUp: z.boolean().default(true),
        softLimit: positiveInt.max(MAX_REVIEW_ROUNDS).default(4),
      })
      .prefault({}),
  })
  .refine(validEffort, 'Unsupported swarm effort')
  .prefault({});

/**
 * @overload
 * @param {Record<string, unknown>} value - Stored project overrides
 * @returns {Record<string, unknown>} Overrides with legacy review fields normalized.
 */
/**
 * @overload
 * @param {unknown} value - Stored or exported project overrides
 * @returns {unknown} The value to validate against the current schema.
 */
/**
 * Older projects used null to inherit and a flat provider for the reviewer.
 * Swarm settings still use that flat shape.
 * @param {any} value - Stored or exported project overrides
 * @returns {unknown} A settings value ready for schema validation.
 */
export function storedProjectReview(value) {
  if (value?.review === null) {
    const { review: _review, ...rest } = value;
    return rest;
  }
  if (isPlainObject(value?.review) && Object.hasOwn(value.review, 'provider')) {
    const { provider, ...review } = value.review;
    if (provider !== null && review.reviewer === undefined) {
      review.reviewer = { provider };
    }
    return { ...value, review };
  }
  return value;
}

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
  serverUser: z
    .string()
    .max(64)
    .regex(/^(?:\*|[\w.@\\-]+)$/, 'a local user, a uid, or * for any user')
    .refine(
      user => !user.startsWith('vespiary-'),
      'jobs and runners work as this user: run the model server as another one'
    )
    .nullish(),
};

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
        defaultEffort: z.enum(efforts).nullable().default(null),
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
        defaultEffort: z.enum(commonEfforts).nullable().default(null),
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
          args => grokExtraArgs(args).length === args.length,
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
        enabled: z.boolean().default(false),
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
  // Older dashboards saved a new default at the head of the retry list.
  // Keep the model jobs already used, including the rest of that list.
  .overwrite(providers => {
    for (const id of LOCAL_PROVIDER_IDS) {
      const local = providers[id];
      local.model = local.preferredModels[0] ?? local.model;
    }
    return providers;
  })
  .prefault({});

/** Keep pins local to their provider and failover local to its pin.
 * @param {{provider?:unknown,account?:unknown,accountFailover?:boolean}} current - Saved target
 * @param {Record<string,unknown>} patch - Mutable target changes
 * @param {boolean} [providerChanged] - Whether the effective provider changed
 */
export function applyAccountPatch(
  current,
  patch,
  providerChanged = patch.provider !== undefined &&
    patch.provider !== current.provider
) {
  if (providerChanged && patch.account === undefined && current.account) {
    patch.account = null;
  }
  if (
    patch.account !== undefined &&
    patch.account !== current.account &&
    current.accountFailover &&
    patch.accountFailover === undefined
  ) {
    patch.accountFailover = false;
  }
}
