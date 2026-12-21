import { z } from 'zod';

import { scrubText } from '#core/scrub.mjs';

import {
  advisoriesSchema,
  advisoryStatusSchema,
} from './advisories/schemas.mjs';
import { INSTALL_COMMAND } from './constants.mjs';

/**
 * A bounded string.
 *
 * @param {number} [max] - Its longest length
 * @returns {z.ZodString} The schema
 */
const text = (max = 500) => z.string().max(max);
const version = text(128)
  .regex(/^[0-9A-Za-z.+~:_^-]+$/)
  .refine(value => scrubText(value) === value)
  .nullable();

/** A target: `agent:<name>`, `system:<tool>` or `vespiary`. */
const targetSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^(?:agent|system):[a-z][a-z0-9-]*$|^vespiary$/);

// Cluster Compose needs about 3,230 characters for project selection and pin checks.
const MAX_COMMAND_LENGTH = 4096;

const itemSchema = z.strictObject({
  id: targetSchema,
  kind: z.enum(['agent', 'system', 'vespiary']),
  label: text(100),
  installed: version,
  latest: version,
  source: text(200).nullable(),
  state: z.enum(['current', 'outdated', 'waiting', 'missing', 'unknown']),
  install: z.enum([
    'npm',
    'native',
    'package',
    'tarball',
    'image',
    'checkout',
    'other',
    'none',
  ]),
  path: text(4096).nullable(),
  applicable: z.boolean(),
  command: text(MAX_COMMAND_LENGTH).nullable(),
  docsUrl: z
    .url({ protocol: /^https$/ })
    .max(500)
    .optional(),
  note: text(2000).nullable(),
  restartPending: z.boolean().optional(),
  advisories: advisoriesSchema.optional(),
});

const resultSchema = z.strictObject({
  requestId: text(100),
  target: targetSchema,
  ok: z.boolean(),
  from: version,
  to: version,
  at: z.number().int().min(0),
  error: text(4000).optional(),
  note: text(1000).optional(),
});

const packageName = z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,63}$/);
const debVersion = text(128).regex(/^[A-Za-z0-9.+~:-]+$/);
/** A version in a run's result: empty for a package dpkg no longer lists. */
const runVersion = debVersion.or(z.literal(''));

export const systemPackageSchema = z.strictObject({
  name: packageName,
  installed: debVersion,
  candidate: debVersion,
});

/** The root helper's result file, as the daemon reads it. */
export const systemRunSchema = z.object({
  id: text(100).nullable(),
  ok: z.boolean(),
  startedAt: z.number().int().min(0),
  finishedAt: z.number().int().min(0),
  packages: z
    .array(
      z.strictObject({ name: packageName, from: runVersion, to: runVersion })
    )
    .max(32),
  skipped: z.array(packageName).max(32),
  error: text(4000).optional(),
});

export const systemSchema = z.strictObject({
  helper: z.enum(['installed', 'missing', 'mismatch', 'unsupported']),
  packages: z.array(systemPackageSchema).max(32),
  lastRun: systemRunSchema.nullable(),
  // Shown to admins to copy and run as root: only the install command, with
  // the options it takes.
  install: z.string().max(500).regex(INSTALL_COMMAND).optional(),
});

const reportSchema = z.strictObject({
  nodeId: text(100),
  checkedAt: z.number().int().min(0),
  latestCheckedAt: z.number().int().min(0).nullable(),
  items: z.array(itemSchema).max(50),
  last: resultSchema.nullable(),
  system: systemSchema.optional(),
  advisories: advisoryStatusSchema.optional(),
});

export const rolloutReport = z.strictObject({
  channel: z.enum(['systemd', 'docker', 'coder', 'unavailable']),
  version: z.string().max(64),
  id: z.uuid().optional(),
  state: z
    .enum(['installing', 'checking', 'healthy', 'rolled-back', 'failed'])
    .optional(),
  detail: z.string().max(500).optional(),
});

/** What a satellite sends the primary every sync. */
export const syncBody = z.strictObject({
  rollout: rolloutReport.optional(),
  report: reportSchema.nullable(),
  request: z
    .strictObject({
      id: text(100),
      state: z.enum(['queued', 'draining', 'waiting', 'running']),
      detail: text(500).nullable().optional(),
    })
    .nullable()
    .default(null),
});

export const checkBody = z.strictObject({
  node: z.string().min(1).max(100).optional(),
});

export const applyBody = z.strictObject({
  node: z.string().min(1).max(100).optional(),
  target: targetSchema,
  version: z
    .string()
    .min(1)
    .max(64)
    .regex(/^(?:latest|stable|\d+\.\d+\.\d+[\w.-]*)$/)
    .optional(),
  mode: z.enum(['now', 'after-drain']).default('now'),
  /** The target typed again, so an update is never one stray click. */
  confirm: z.string().max(64),
});

export const nodeParams = z.strictObject({
  id: z.string().min(1).max(100),
});
