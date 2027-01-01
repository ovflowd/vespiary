import { z } from 'zod';

import { providerId } from '../fields.mjs';

export const repairModels = z
  .array(
    z
      .string()
      .max(200)
      .regex(/^[a-z]+(?::[^\s]+)?$/)
      .refine(
        value => providerId.safeParse(value.split(':')[0]).success,
        'Unknown repair provider'
      )
  )
  .max(12);
/** A model on the node itself; empty for none. */
const localModel = z
  .string()
  .max(200)
  .regex(/^(?:(?:ollama|mlx):\S+)?$/, 'Expected ollama:model or mlx:model');
const output = z
  .string()
  .min(1)
  .max(255)
  .regex(/^(?!\/|.*(?:^|\/)\.{1,2}(?:\/|$))[^\0\\]+$/);
const generator = z.strictObject({
  paths: z.array(output).min(1).max(32),
  command: z
    .array(
      z
        .string()
        .min(1)
        .max(2048)
        .regex(/^[^\0]+$/)
    )
    .min(1)
    .max(64),
});

export const baseBranch = z
  .string()
  .max(255)
  .regex(
    /^(?!-)(?!.*\.\.)(?!.*\.lock(?:\/|$))[\w-][\w.-]*(?:\/[\w-][\w.-]*)*(?<!\.)$/
  );

const checks = z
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
  .max(64);

export const landPolicy = z.strictObject({
  enabled: z.boolean().default(false),
  baseBranches: z.array(baseBranch).max(32).default([]),
  queueReviewedWork: z.boolean().default(false),
  approvalMode: z
    .enum(['per-entry', 'standing', 'automatic'])
    .default('per-entry'),
  // Additional names never replace protected checks for grants.
  requiredChecks: z
    .array(
      z
        .string()
        .min(1)
        .max(255)
        .regex(/^\S(?:.*\S)?$/)
        .refine(name => !/[\p{Cc}]/u.test(name))
    )
    .max(100)
    .optional(),
  approvalHours: z.int().min(1).max(168).default(1),
  requireSignature: z.boolean().default(true),
  checks: checks.default([]),
  checkReaders: z
    .array(
      z.strictObject({
        command: checks.element,
        reader: z.enum(['node', 'junit']),
      })
    )
    .max(64)
    .optional(),
  firstFixModel: z
    .string()
    .max(200)
    .refine(
      value => !value || repairModels.element.safeParse(value).success,
      'Expected a repair provider and model'
    )
    .optional(),
  // Without a default, saving the queue settings never writes a key that an
  // older node on the same store refuses. `null` takes the key out again.
  jobChecks: z.preprocess(value => value ?? undefined, checks.optional()),
  allowBaselineFailures: z.boolean().default(true),
  mergeMethod: z.enum(['squash', 'rebase', 'keep']).default('squash'),
  preparationConcurrency: z.int().min(1).max(16).default(2),
  batchSize: z.int().min(1).max(16).default(1),
  batchWaitSeconds: z.int().min(0).max(3600).default(60),
  speculativeGroupSize: z.int().min(1).max(1).default(1),
  waitForRequiredCI: z.boolean().default(false),
  pauseOnRedBase: z.boolean().default(false),
  requeueOnMovedBase: z.boolean().default(true),
  maxRetries: z.int().min(0).max(100).default(3),
  conflicts: z.boolean().default(true),
  repairModels: repairModels.default([]),
  // Optional for the same reason as `jobChecks`. Unset or empty means off; a
  // project's empty value turns off the one from the global settings.
  localRepairModel: z.preprocess(
    value => value ?? undefined,
    localModel.optional()
  ),
  maxRepairAttempts: z.int().min(0).max(12).default(4),
  requireLightweightReview: z.boolean().default(true),
  gateRepairAttempts: z.int().min(0).max(5).default(0),
  autoLandAfterRepair: z.boolean().default(true),
  regenerate: z
    .array(generator)
    .max(32)
    .default([
      {
        paths: ['package-lock.json'],
        command: ['npm', 'install', '--package-lock-only', '--ignore-scripts'],
      },
      {
        paths: ['THIRD_PARTY_NOTICES'],
        command: ['node', 'scripts/licenses.mjs', '--write'],
      },
      {
        paths: ['docs/api/openapi.json', 'docs/api.md'],
        command: ['npm', 'run', 'docs:api'],
      },
    ]),
  staleDays: z.int().min(1).max(3650).default(30),
  failedRetentionHours: z.int().min(0).max(8760).default(72),
  historyDays: z.int().min(1).max(3650).default(30),
  queueFixOnFailure: z.boolean().default(false),
  // Optional for the same reason as `jobChecks`. Unset means off.
  parkStoppedConflicts: z.preprocess(
    value => value ?? undefined,
    z.boolean().optional()
  ),
});
export const mergeQueueSchema = landPolicy
  .extend({
    // Here an empty value is none, which an older node accepts again.
    firstFixModel: z.preprocess(
      value => (value === '' ? undefined : value),
      landPolicy.shape.firstFixModel
    ),
    localRepairModel: z.preprocess(
      value => (value === '' ? undefined : value),
      landPolicy.shape.localRepairModel
    ),
    // In a project an empty list replaces the one from here. Here it is none.
    jobChecks: z.preprocess(
      value => (Array.isArray(value) && !value.length ? undefined : value),
      landPolicy.shape.jobChecks
    ),
  })
  .prefault({});

/** The queue settings of one project: its sparse overrides over the global
 * defaults. The older `land` policy also turned on automatic enrollment.
 * @param {z.output<typeof landPolicy>} defaults - Global queue settings
 * @param {Record<string, any>} overrides - The project's `providerOverrides`
 * @returns {z.output<typeof landPolicy>} Every setting, validated */
export function resolveQueue(defaults, { land, mergeQueue }) {
  return landPolicy.parse({
    ...defaults,
    ...(land ? { queueReviewedWork: true, ...land } : {}),
    ...mergeQueue,
  });
}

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
 * @param {any} value - Stored policy
 * @returns {unknown}
 * The stored value with any recognized legacy policy shape normalized.
 */
export function storedPolicy(value) {
  const size = value?.speculativeGroupSize;
  if (Number.isInteger(size) && size > 1) {
    warnSerialQueue();
    return { ...value, speculativeGroupSize: 1 };
  }
  return value;
}
export const storedMergeQueue = z.preprocess(storedPolicy, mergeQueueSchema);
