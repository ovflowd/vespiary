import { z } from 'zod';

import { MAX_SLOTS } from '../constants.mjs';
import { githubInstallSchema } from '../manifest.mjs';
import { MAX_EVENTS_PER_TICK } from './constants.mjs';
import { hookEventSchema } from './jobs.mjs';

/**
 * The ops a primary asks a satellite that hosts GitHub Actions slots. The
 * primary holds the GitHub credential and decides; the node only reports
 * its slots and starts and stops the units root installed for them.
 */
export const CI_OPS = /** @type {const} */ ([
  'ci.observe',
  'ci.start',
  'ci.stop',
  'ci.release',
]);

const slot = z.number().int().min(1).max(MAX_SLOTS);
const callId = z.string().min(8).max(100);
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const word = z.string().regex(/^[\w./:@%+=,-]+$/);

const unit = z.strictObject({
  activeState: z.string().max(32),
  subState: z.string().max(32),
  mainPid: z.number().int().min(0),
  result: z.string().max(32),
  exitStatus: z.number().int().nullable().optional(),
});

// Strict older peers accept arbitrary call IDs but reject extra result
// fields. Only send receipt identities when the caller uses this prefix.
export const CI_RECEIPT_CALL_PREFIX = 'receipt:';

const receipt = z.string().regex(/^\d{1,20}$/);
const cleanup = z.strictObject({
  ok: z.boolean(),
  at: z.number().int().min(0),
  detail: z.string().max(200),
  receipt: receipt.optional(),
});

// A JIT config is base64, a few KiB; root accepts a start file of 64 KiB.
const jitConfig = z
  .string()
  .min(1)
  .max(60_000)
  .regex(/^[A-Za-z0-9+/=]+$/, 'not a JIT config');

const persistent = z.strictObject({
  url: z.string().regex(/^https:\/\/github\.com\/[\w./-]{1,200}$/),
  token: z.string().regex(/^[\w-]{1,200}$/),
  name: z.string().regex(/^[\w.-]{1,64}$/),
  labels: z.array(word.max(50)).max(32),
  // As `envValue` takes it, so a bad one is refused before anything runs.
  group: z
    .string()
    .max(80)
    .regex(/^[\w./:@%+=,-]+(?: [\w./:@%+=,-]+)*$/),
  workFolder: word.max(200),
});

/** The parameters of each op, checked on the node before it acts. */
export const CI_OP_PARAMS = Object.freeze({
  // `passId` makes a resent call harmless: the node answers it with the
  // first answer, so hook events it read and deleted are never lost.
  'ci.observe': z.strictObject({
    passId: callId,
    slots: z.array(slot).max(MAX_SLOTS),
  }),
  // A resent start (same `startId`) gets the first one's answer instead of
  // a second start.
  'ci.start': z
    .strictObject({
      slot,
      startId: callId,
      cleanupOnly: z.literal(true).optional(),
      jitConfig: jitConfig.optional(),
      persistent: persistent.optional(),
      memory: z
        .string()
        .regex(/^\d+[KMGT]?$/)
        .nullable()
        .optional(),
      cpu: z
        .string()
        .regex(/^\d+%$/)
        .nullable()
        .optional(),
    })
    .refine(
      params =>
        [params.cleanupOnly, params.jitConfig, params.persistent].filter(
          Boolean
        ).length === 1,
      'pass a JIT config, a persistent registration or a cleanup request'
    ),
  'ci.stop': z.strictObject({ slot }),
  // The runner GitHub lists for the node's architecture. The node fetches
  // it from the actions/runner release itself, never from an address the
  // primary names, and checks the checksum.
  'ci.release': z.strictObject({
    version,
    filename: z
      .string()
      .regex(/^actions-runner-linux-(?:x64|arm64)-\d+\.\d+\.\d+\.tar\.gz$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});

/** What each op answers, checked on the primary before anyone sees it. */
export const CI_OP_RESULTS = Object.freeze({
  'ci.observe': z.strictObject({
    // Null when root installed no GitHub slots on the node.
    install: githubInstallSchema.nullable(),
    diskFree: z.number().int().min(0).nullable(),
    runner: version.nullable(),
    slots: z
      .array(
        z.strictObject({
          n: slot,
          unit,
          events: z.array(hookEventSchema).max(MAX_EVENTS_PER_TICK),
          cleanup: cleanup.nullable(),
          worker: z.boolean(),
          memory: z.number().int().min(0).nullable(),
        })
      )
      .max(MAX_SLOTS),
  }),
  'ci.start': z.strictObject({
    started: z.literal(true),
    cleanupBefore: receipt.nullable().optional(),
  }),
  'ci.stop': z.strictObject({ stopped: z.literal(true) }),
  'ci.release': z.strictObject({
    // The version in the node's cache, and whether it still fetches one.
    version: version.nullable(),
    pending: z.boolean(),
    error: z.string().max(500).nullable(),
  }),
});
