import { z } from 'zod';

import { MAX_CONCURRENT_JOBS, MAX_JOB_ATTEMPTS } from '../constants.mjs';
import {
  envMap,
  extraArgs,
  nonNegativeInt,
  origin,
  positiveInt,
  providerId,
} from '../fields.mjs';

export const orchestratorSchema = z
  .strictObject({
    provider: providerId.default('claude'),
    model: z.string().min(1).nullable().default(null),
    account: z.string().min(1).nullable().default(null),
    mode: z.enum(['tmux', 'headless']).default('tmux'),
    enabled: z.boolean().default(true),
    promptAppend: z.string().max(20_000).default(''),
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
  })
  .prefault({});

export const swarmSchema = z
  .strictObject({
    provider: providerId.default('codex'),
    model: z.string().min(1).nullable().default(null),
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
  .prefault({});

const providerCommon = {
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
  model: z.string().min(1).nullable().default(null),
  maxConcurrentJobs: positiveInt.max(MAX_CONCURRENT_JOBS).default(1),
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
        via: z.enum(['auto', 'cli', 'opencode']).default('auto'),
        model: z.string().min(1).nullable().default(null),
      })
      .prefault({}),
    perplexity: z
      .strictObject({
        ...providerCommon,
        model: z.string().min(1).default('sonar-pro'),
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
