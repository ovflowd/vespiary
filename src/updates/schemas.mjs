import { z } from 'zod';

/**
 * A bounded string.
 *
 * @param {number} [max] - Its longest length
 * @returns {z.ZodString} The schema
 */
const text = (max = 500) => z.string().max(max);
const version = text(64).nullable();

/** A target: `agent:<name>`, `system:<tool>` or `vespiary`. */
export const targetSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^(?:agent|system):[a-z][a-z0-9-]*$|^vespiary$/);

export const itemSchema = z.strictObject({
  id: targetSchema,
  kind: z.enum(['agent', 'system', 'vespiary']),
  label: text(100),
  installed: version,
  latest: version,
  source: text(200).nullable(),
  state: z.enum(['current', 'outdated', 'missing', 'unknown']),
  install: z.enum([
    'npm',
    'native',
    'package',
    'image',
    'checkout',
    'other',
    'none',
  ]),
  path: text(4096).nullable(),
  applicable: z.boolean(),
  command: text(2000).nullable(),
  note: text(2000).nullable(),
  restartPending: z.boolean().optional(),
});

export const resultSchema = z.strictObject({
  requestId: text(100),
  target: targetSchema,
  ok: z.boolean(),
  from: version,
  to: version,
  at: z.number().int().min(0),
  error: text(4000).optional(),
  note: text(1000).optional(),
});

export const reportSchema = z.strictObject({
  nodeId: text(100),
  checkedAt: z.number().int().min(0),
  latestCheckedAt: z.number().int().min(0).nullable(),
  items: z.array(itemSchema).max(50),
  last: resultSchema.nullable(),
});

/** What a satellite sends the primary every sync. */
export const syncBody = z.strictObject({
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
