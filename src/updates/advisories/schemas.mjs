import { z } from 'zod';

import {
  ADVISORY_LINK,
  MAX_ADVISORIES,
  SEVERITIES,
  SUMMARY_CHARS,
} from './constants.mjs';

/**
 * An advisory as a report carries it. A satellite's report is its own word,
 * so the link is held to the hosts an advisory may point at.
 */
export const advisorySchema = z.strictObject({
  id: z.string().min(1).max(100),
  aliases: z.array(z.string().min(1).max(100)).max(5),
  severity: z.enum(SEVERITIES).nullable(),
  score: z.number().min(0).max(10).nullable(),
  cvss: z.string().max(300).nullable(),
  summary: z.string().max(SUMMARY_CHARS).nullable(),
  fixed: z.string().max(128).nullable(),
  url: z.string().max(500).regex(ADVISORY_LINK),
});

export const advisoriesSchema = z.array(advisorySchema).max(MAX_ADVISORIES);

export const advisoryStatusSchema = z.strictObject({
  enabled: z.boolean(),
  checkedAt: z.number().int().min(0).nullable(),
  error: z.string().max(1000).nullable(),
});
