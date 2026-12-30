import { z } from 'zod';

import { LEVELS } from './constants.mjs';

/** The most actions a report carries over a node's tunnel. */
const MAX_ACTIONS = 5000;

const bytes = z.number().min(0);
const rows = z.number().int().min(0).nullable();

/**
 * A janitor pass's report as another node hands it over: checked on the
 * primary before anyone sees it, extra fields dropped.
 */
export const reportSchema = z.object({
  at: z.number().int().min(0),
  nodeId: z.string().min(1).max(64),
  apply: z.boolean(),
  level: z.enum(LEVELS),
  disk: z.object({
    path: z.string().max(4096),
    usedPct: z.number().min(0).max(100),
    freeBytes: bytes,
  }),
  ranFull: z.boolean(),
  lastFullAt: z.number().int().min(0).nullable(),
  actions: z
    .array(
      z.object({
        what: z.string().max(200),
        path: z.string().max(4096),
        bytes,
        done: z.boolean(),
        note: z.string().max(1000),
      })
    )
    .max(MAX_ACTIONS),
  reclaimableBytes: bytes,
  pruned: z
    .object({
      events: rows,
      samples: rows,
      audit: rows,
      tunnelSessions: rows.optional(),
      checkHistory: rows.optional(),
    })
    .nullable(),
  alert: z.string().max(1000),
});

/** What a pass asks for: delete for real, and a full pass. */
export const passSchema = z.strictObject({
  apply: z.boolean().default(false),
  full: z.boolean().default(false),
});
