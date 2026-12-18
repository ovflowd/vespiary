import { z } from 'zod';

import { slug } from '#config/fields.mjs';
import { MAX_SLOTS, PLAIN_WORD } from '#runners/constants.mjs';
import { RUNNER_KIND_IDS } from '#runners/kinds.mjs';

/**
 * How the runners appear where sessions start: the vendor gets it as a
 * flag, so one plain word.
 */
const poolLabel = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(PLAIN_WORD, 'one word: letters, digits and ._/:@%+=,-, no spaces');

export const addPoolSchema = z.strictObject({
  node: z.string().min(1).max(100),
  kind: z.enum(RUNNER_KIND_IDS),
  name: slug.optional(),
  instances: z.number().int().min(1).max(MAX_SLOTS),
  label: poolLabel.nullable().optional(),
  mcp: z.boolean().default(true),
  secret: z.string().min(1).max(16_384).optional(),
  options: z.record(z.string(), z.unknown()).default({}),
});

export const updatePoolSchema = z.strictObject({
  instances: z.number().int().min(1).max(MAX_SLOTS).optional(),
  label: poolLabel.nullable().optional(),
  mcp: z.boolean().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
