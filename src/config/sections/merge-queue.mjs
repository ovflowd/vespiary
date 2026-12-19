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
  speculativeGroupSize: z.int().min(1).max(16).default(1),
  waitForRequiredCI: z.boolean().default(false),
  pauseOnRedBase: z.boolean().default(false),
  requeueOnMovedBase: z.boolean().default(true),
  maxRetries: z.int().min(0).max(100).default(3),
  queueFixOnFailure: z.boolean().default(false),
});
export const mergeQueueSchema = landPolicy.prefault({});
