import { z } from 'zod';

import { NODE_CAPABILITIES, PROVIDER_IDS } from '#config/constants.mjs';
import {
  cpuOfferSchema,
  memoryOfferSchema,
  memoryOutcomeSchema,
} from '#config/sections/capacity.mjs';
import { NODE_NAME_MAX } from '#core/node-name.mjs';
import { seenRunsSchema } from '#executor/check-report.mjs';
import { launchLimits } from '#executor/controls.mjs';
import { acpRecord } from '#providers/acp/schema.mjs';
import { FAILURE_KINDS, RESULT_TEXT_MAX } from '#services/constants.mjs';
import { forwardTarget } from '#services/forwards.mjs';
import { sampleSchema } from '#services/samples.mjs';
import { usageSchema } from '#services/usage.mjs';
import { fitsInteger } from '#store/sql.mjs';

import {
  COPY_BYTES,
  COPY_FINISHED_JOBS,
  COPY_OPEN_JOBS,
  COPY_PROJECTS,
  COPY_TITLE_CHARS,
  MAX_RECORDS,
} from './constants.mjs';

const nodeIdSchema = z.string().regex(/^n_[0-9a-z]{4,60}$/, 'not a node id');

export const joinBody = z.strictObject({
  nodeId: nodeIdSchema,
  name: z.string().trim().min(1).max(NODE_NAME_MAX),
  nameFromHost: z.boolean().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).default([]),
  capacity: z.number().int().min(0).max(1000).nullable().default(null),
  version: z.string().min(1).max(64),
  address: z.string().min(1).max(500).nullable().optional(),
  platform: z.string().min(1).max(32).nullable().optional(),
  capabilities: z
    .array(z.enum(NODE_CAPABILITIES))
    .max(NODE_CAPABILITIES.length)
    .nullable()
    .optional(),
});

export const swapBody = z.strictObject({});

// Development builds of 0.3.0 still send these. Refusing them would lose a job.
const ignored = z.unknown().optional();

export const leaseBody = z.strictObject({
  protocol: z.number().int().positive().optional(),
  smoke: z.boolean().optional(),
  cpu: cpuOfferSchema.optional(),
  memory: memoryOfferSchema.optional(),
  pendingTerms: z.array(z.string().min(1).max(150)).optional(),
  // The same id on a retry returns the lease the lost response carried
  // instead of leasing another job.
  requestId: z.string().min(8).max(100).optional(),
  capacity: z.number().int().min(0).max(1000).nullable().optional(),
  gpuCapacity: z.number().int().min(0).max(1000).nullable().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  projects: z.array(z.string().min(1).max(100)).max(500).optional(),
  heldProjects: z.array(z.string().min(1).max(100)).max(500).optional(),
  unavailable: z
    .partialRecord(
      z.enum(PROVIDER_IDS),
      z.enum([
        'is disabled',
        'is unavailable',
        'is signed out',
        'has no enabled accounts',
        'hit its weekly limit',
        'has no account outside cooldown or usage limits',
      ])
    )
    .optional(),
  signedOut: z.array(z.enum(PROVIDER_IDS)).max(PROVIDER_IDS.length).optional(),
  agentTrailer: z.boolean().optional(),
  providerLimits: z
    .record(z.string().min(1).max(32), z.number().int().min(0).max(1000))
    .optional(),
  ruleProof: ignored,
});

const leaseRef = {
  jobId: z.string().min(1).max(100),
  leaseToken: z.string().min(1).max(200),
};

export const leaseRefBody = z.strictObject(leaseRef);

export const runningBody = z.strictObject({
  ...leaseRef,
  attempt: z.string().uuid().optional(),
  limits: launchLimits.optional(),
  usedAccountId: z.string().max(128).nullish(),
  usedAccountLabel: z.string().min(1).max(200).nullish(),
  pid: z.preprocess(fitsInteger, z.number().int().min(0).nullable().optional()),
  branch: z.string().min(1).max(200).nullable().optional(),
  acp: acpRecord.optional(),
});

// Windows has exit codes of 32 bits without a sign.
const exitCode = z.preprocess(
  fitsInteger,
  z.number().int().nullable().optional()
);

export const completeBody = z.strictObject({
  shadow: ignored,
  memory: memoryOutcomeSchema.optional(),
  ...leaseRef,
  attempt: runningBody.shape.attempt,
  exitCode,
  resultSummary: z.string().max(4000).nullable().optional(),
  resultText: z.string().max(RESULT_TEXT_MAX).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const failBody = z.strictObject({
  shadow: ignored,
  memory: memoryOutcomeSchema.optional(),
  ...leaseRef,
  attempt: runningBody.shape.attempt,
  error: z.string().min(1).max(4000),
  checkRuns: seenRunsSchema.optional(),
  gateFailureSummary: z.string().max(1200).optional(),
  acp: acpRecord.optional(),
  // A newer node may know more kinds. The text still says what happened.
  kind: z.preprocess(
    kind => FAILURE_KINDS.find(known => known === kind),
    z.enum(FAILURE_KINDS).optional()
  ),
  baseMoved: z.boolean().optional(),
  modelRejected: z.boolean().optional(),
  retryable: z.boolean().optional(),
  exitCode,
  usageLimited: z
    .strictObject({ availableAt: z.number().int().min(0) })
    .optional(),
});

const satelliteUsage = usageSchema.extend({
  snapshot: usageSchema.shape.snapshot
    .unwrap()
    .required({ leaseToken: true })
    .optional(),
});

export const usageBody = z.strictObject({
  records: z.array(satelliteUsage).min(1).max(MAX_RECORDS),
});

export const samplesBody = z.strictObject({
  records: z.array(sampleSchema).min(1).max(MAX_RECORDS),
});

// Usage that is final goes alone, before the job's result.
const liveUsage = usageSchema.extend({
  jobId: z.string().min(1).max(100),
  snapshot: usageSchema.shape.snapshot
    .unwrap()
    .extend({ final: z.literal(false).optional() })
    .required({ leaseToken: true }),
});

export const recordsBody = z.strictObject({
  start: z.string().min(8).max(64),
  seq: z.number().int().positive(),
  sentAt: z.number().int(),
  usage: z.array(liveUsage).max(MAX_RECORDS),
  samples: z.array(sampleSchema).max(MAX_RECORDS),
});

export const nodeBody = z.strictObject({
  stats: z.record(z.string(), z.unknown()).optional(),
});

export const forwardBody = z.strictObject({
  forward: forwardTarget.nullable(),
});

export const tunnelQuery = z.strictObject({
  view: z.literal('nodes').optional(),
  node: z.string().min(1).max(100).optional(),
  hours: z.coerce.number().int().min(0).max(168).default(24),
  limit: z.coerce.number().int().min(1).max(100).default(8),
  offset: z.coerce.number().int().min(0).max(2147483647).default(0),
});

const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const copyBody = z.strictObject({ have: digest.optional() });

const short = z.string().max(200);
const moment = z.number().int().nonnegative();

// Objects that drop unknown fields: a newer primary may send more, and a node
// keeps none of it.
const nodeCopy = z.object({
  projects: z.array(z.object({ id: short, name: short })).max(COPY_PROJECTS),
  jobs: z
    .array(
      z.object({
        id: short,
        projectId: short,
        title: z.string().max(COPY_TITLE_CHARS).optional(),
        kind: short,
        state: short,
        priority: z.number().int(),
        createdAt: moment.optional(),
        startedAt: moment.nullable().optional(),
        finishedAt: moment.nullable().optional(),
        here: z.boolean().optional(),
      })
    )
    .max(COPY_OPEN_JOBS + COPY_FINISHED_JOBS),
  cut: z.boolean(),
});

/** What a node takes of the answer to `/cluster/copy`. */
export const copyAnswer = z.union([
  z.object({ unchanged: z.literal(true) }),
  z.object({
    digest,
    copy: nodeCopy.refine(
      copy => Buffer.byteLength(JSON.stringify(copy)) <= COPY_BYTES,
      'too large'
    ),
  }),
]);

/** The row a node keeps, with when and from whom it got it. */
export const storedCopy = z.object({
  primary: z.string(),
  digest,
  savedAt: moment,
  copy: nodeCopy,
});
