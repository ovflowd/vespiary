import { z } from 'zod';

export const baseBranch = z
  .string()
  .max(255)
  .regex(
    /^(?!-)(?!.*\.\.)(?!.*\.lock(?:\/|$))[\w-][\w.-]*(?:\/[\w-][\w.-]*)*(?<!\.)$/
  );

export const landPolicy = z.strictObject({
  enabled: z.boolean().default(false),
  baseBranches: z.array(baseBranch).max(32).default([]),
  queueReviewedWork: z.boolean().default(false),
  approvalMode: z.enum(['per-entry', 'standing']).default('per-entry'),
  approvalHours: z.int().min(1).max(168).default(1),
  requireSignature: z.boolean().default(true),
  checks: z
    .array(
      z
        .array(
          z
            .string()
            .min(1)
            .max(2048)
            .regex(/^[^\0]+$/)
        )
        .min(1)
        .max(100)
    )
    .max(64)
    .default([]),
  allowBaselineFailures: z.boolean().default(true),
  mergeMethod: z.enum(['squash', 'rebase', 'keep']).default('squash'),
  speculativeGroupSize: z.int().min(1).max(1).default(1),
  waitForRequiredCI: z.boolean().default(false),
  pauseOnRedBase: z.boolean().default(false),
  requeueOnMovedBase: z.boolean().default(true),
  maxRetries: z.int().min(0).max(100).default(3),
  staleDays: z.int().min(1).max(3650).default(30),
  queueFixOnFailure: z.boolean().default(false),
});
export const mergeQueueSchema = landPolicy.prefault({});

export const serialWarning =
  'Legacy merge queue speculativeGroupSize reduced to 1. Protected bases are unchanged.';
let warned = false;

/** Report the upgrade once even when several stored policies need repair. */
export function warnSerialQueue() {
  if (!warned) {
    warned = true;
    process.emitWarning(serialWarning);
  }
}

/** Preserve sparse overrides and reject unrelated invalid fields at validation.
 * @param {any} value - Stored policy */
export function storedPolicy(value) {
  const size = value?.speculativeGroupSize;
  if (Number.isInteger(size) && size > 1) {
    warnSerialQueue();
    return { ...value, speculativeGroupSize: 1 };
  }
  return value;
}
export const storedMergeQueue = z.preprocess(storedPolicy, mergeQueueSchema);
