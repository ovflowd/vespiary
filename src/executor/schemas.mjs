import { z } from 'zod';

import { policyFields } from '#config/sections/git-policy.mjs';
import { FALLBACK_MAX } from '#providers/acp/constants.mjs';
import { fixUsage } from '#services/fix-usage.mjs';
import { lenientWindowsSchema } from '#services/usage-windows.mjs';
import { boundResultText } from '#src/review/contract.mjs';

import { checkRunsSchema, seenRunsSchema } from './check-report.mjs';
import {
  DEFAULT_CANCEL_GRACE_MS,
  GPU_PROBE_OUTPUT_MAX,
  LAUNCHER_NAMES_MAX,
  SANDBOX_PROBE_STDERR_MAX,
  STATUS_ERROR_MAX,
} from './constants.mjs';
import { AGENT_GROUP } from './job-group.mjs';

/**
 * `launch.json`: what the exec wrapper runs, written by the daemon before it
 * starts the wrapper.
 */
/** A job that writes and runs in the executor's bubblewrap, see job-sandbox. */
const confineSchema = z
  .strictObject({
    root: z.string().min(1),
    commonDir: z.string().nullable(),
    gitDir: z.string().nullable(),
  })
  .nullable()
  .optional();

export const launchSpecSchema = z.strictObject({
  version: z.literal(1),
  readers: z
    .array(z.enum(['node', 'junit']).nullable())
    .max(64)
    .optional(),
  checkBase: z
    .string()
    .regex(/^[a-f0-9]{40,64}$/)
    .optional(),
  targetRuns: checkRunsSchema.optional(),
  allowInherited: z.boolean().optional(),
  queueIntegration: z.boolean().optional(),
  checks: z.array(z.array(z.string()).min(1)).optional(),
  gate: z
    .strictObject({
      firstFix: z
        .strictObject({
          target: fixUsage.shape.target,
          spent: z.boolean().optional(),
          base: z
            .string()
            .regex(/^[a-f0-9]{40,64}$/)
            .optional(),
          invocation: z
            .strictObject({
              provider: fixUsage.shape.provider.unwrap(),
              model: z.string().nullable(),
              parser: z.string(),
              command: z.string().min(1),
              args: z.array(z.string()),
              accountId: fixUsage.shape.accountId,
              confine: confineSchema,
            })
            .optional(),
        })
        .optional(),
      commands: z.array(z.array(z.string()).min(1)),
      // Commands that the author's last lines can leave out.
      optional: z
        .strictObject({
          base: z.string().min(1),
          everything: z.array(z.string()),
          named: z.array(z.string()),
          steps: z.array(
            z.strictObject({
              name: z.string(),
              index: z.number().int().min(0),
              command: z.array(z.string()).min(1),
              when: z.array(z.string()),
              tests: z.array(z.string()),
            })
          ),
        })
        .optional(),
      root: z.string().min(1),
      resumeArgs: z.array(z.string()),
      recheck: z.string().min(1).max(200).optional(),
      env: z.array(z.string()),
    })
    .optional(),
  pendingMerge: z
    .string()
    .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
    .optional(),
  workspaceRoot: z.string().min(1).optional(),
  checksEnv: z.array(z.string()).optional(),
  jobId: z.string().min(1),
  attempt: z.string().min(1),
  provider: z.string().min(1),
  parser: z.string().min(1),
  model: z.string().nullable(),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1),
  review: z
    .strictObject({
      root: z.string().min(1),
      // The repository its Git reads come from.
      history: z.string().min(1).optional(),
      commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
      account: z.boolean(),
      files: z.array(z.string()).optional(),
      resumeArgs: z.array(z.string()).optional(),
      // What the reviewer may follow. The export has none of the reviewed ones.
      instructions: z
        .array(
          z.strictObject({
            mode: z.string().regex(/^1(?:00644|00755|20000)$/),
            id: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
            path: z.string().min(1),
          })
        )
        .default([]),
    })
    .optional(),
  stdin: z.enum(['prompt', 'ignore']),
  confine: confineSchema,
  timeoutMs: z.number().int().positive(),
  cancelGraceMs: z.number().int().positive().default(DEFAULT_CANCEL_GRACE_MS),
  // The wrapper runs as the agent user: what it writes must stay readable by
  // the daemon's group.
  shared: z.boolean().default(false),
  hookWorkspace: z
    .strictObject({
      root: z.string(),
      commonDir: z.string().nullable(),
      hooksPath: z.string().optional(),
    })
    .optional(),
  prePush: z
    .array(
      policyFields.shape.prePush.unwrap().element.extend({
        // The command reaches these through a proxy and nothing else.
        hosts: policyFields.shape.hookHosts.unwrap().optional(),
      })
    )
    .max(33)
    .optional(),
  setup: z
    .strictObject({
      command: z.string().min(1),
      reviewInstall: z.boolean().optional(),
      env: z.array(z.string()),
      timeoutMs: z.number().int().positive(),
    })
    .nullable()
    .default(null),
});

const tokenCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * status.json as the daemon reads it: the wrapper runs as the agent's user, so
 * the file is checked rather than trusted, and its text is cut to what the
 * queue stores.
 */
export const jobStatusSchema = z.object({
  checkRuns: seenRunsSchema.optional(),
  gatePassed: z.boolean().optional(),
  checksLeftOut: z.array(z.string().max(60)).max(64).optional(),
  rechecked: z.boolean().optional(),
  gateFailureSummary: z.string().max(1200).optional(),
  mergeReport: z.array(z.string().max(100)).max(64).optional(),
  checkProblems: z.array(z.string().max(300)).max(64).optional(),
  resourceError: z.string().max(120).optional(),
  memoryPeak: z.number().int().nonnegative().optional(),
  attempt: z.string().optional(),
  exitCode: z.number().int().nullable(),
  signal: z.string().max(32).nullable(),
  reason: z.enum([
    'exit',
    'timeout',
    'cancelled',
    'spawn-error',
    'setup-error',
    'provider-config',
  ]),
  error: z
    .string()
    .nullable()
    .transform(text => text?.slice(0, STATUS_ERROR_MAX) ?? null),
  isError: z.boolean(),
  sessionId: z.string().max(200).nullable(),
  reportedModel: z.string().min(1).max(200).nullable().optional(),
  reportedModels: z.array(z.string().min(1).max(200)).max(1000).optional(),
  resultText: z.string().transform(boundResultText),
  usage: z
    .array(
      z.object({
        model: z.string().min(1).max(200).nullable(),
        fix: fixUsage.optional(),
        inputTokens: tokenCount,
        outputTokens: tokenCount,
        cacheReadTokens: tokenCount,
        cacheWriteTokens: tokenCount,
        reasoningTokens: tokenCount,
        costUsd: z.number().min(0).nullable(),
      })
    )
    .max(1000),
  windows: lenientWindowsSchema.optional(),
  adapterFallback: z.string().max(FALLBACK_MAX).optional(),
  startedAt: z.number(),
  finishedAt: z.number(),
});

/** What the daemon asks the agent launcher over its socket. */
export const agentRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('probe') }),
  z.strictObject({
    op: z.literal('clearReviews'),
    jobId: z.string().min(1).max(128),
    attempt: z.string().optional(),
  }),
  // Kills what is left in the control group of one of the launcher's units.
  z.strictObject({
    op: z.literal('endJob'),
    group: z.string().max(4096).regex(AGENT_GROUP),
  }),
  // `vespiary doctor`: runs bubblewrap as the agent user, in the agent unit's
  // sandbox, where Codex runs it.
  z.strictObject({ op: z.literal('sandbox') }),
  // `vespiary doctor`: runs a GPU container as the agent user, with the Docker
  // that user's jobs reach.
  z.strictObject({ op: z.literal('gpu') }),
  // `vespiary doctor`: what the unit leaves its user of groups and files.
  z.strictObject({ op: z.literal('identity') }),
  // Tries the daemon's address, on whose port the unit lets no job listen.
  z.strictObject({
    op: z.literal('port'),
    host: z.union([z.ipv4(), z.ipv6()]),
    port: z.number().int().min(1).max(65_535),
  }),
  // `vespiary doctor`, and a node about to lease: what a job needs, tried on a
  // job folder the daemon made for this.
  z.strictObject({
    op: z.literal('check'),
    jobId: z.string().min(1).max(128),
    env: z.record(z.string(), z.string()),
    commands: z.array(z.string().max(4096)).max(32),
  }),
  z.strictObject({
    op: z.literal('launch'),
    holdForMemory: z.literal(true).optional(),
    jobId: z.string().min(1).max(128),
    env: z.record(z.string(), z.string()),
  }),
]);

/** The agent launcher's answer: who runs the job, as which process. */
export const agentReplySchema = z.strictObject({
  pid: z.number().int().positive(),
  startTime: z.number().int().nullable(),
  uid: z.number().int().nullable(),
  sandbox: z
    .strictObject({
      code: z.number().int().nullable(),
      errorCode: z.string().max(64).nullable(),
      stderr: z.string().max(SANDBOX_PROBE_STDERR_MAX),
    })
    .optional(),
  gpu: z
    .strictObject({
      vendor: z.enum(['nvidia', 'amd']).nullable(),
      code: z.number().int().nullable(),
      errorCode: z.string().max(64).nullable(),
      output: z.string().max(GPU_PROBE_OUTPUT_MAX),
    })
    .optional(),
  refused: z.boolean().nullable().optional(),
  identity: z
    .strictObject({
      gid: z.number().int().nullable(),
      groups: z.array(z.number().int()),
      shown: z.array(z.string()).max(LAUNCHER_NAMES_MAX).nullable(),
      writable: z.array(z.string()).max(LAUNCHER_NAMES_MAX),
    })
    .optional(),
  // Why no wrapper can start the job asked for.
  problem: z.string().max(SANDBOX_PROBE_STDERR_MAX).optional(),
  check: z
    .strictObject({
      problem: z.string().max(SANDBOX_PROBE_STDERR_MAX).nullable(),
      sandbox: z.string().max(SANDBOX_PROBE_STDERR_MAX).nullable(),
      missing: z.array(z.string().max(4096)).max(32),
    })
    .optional(),
});
