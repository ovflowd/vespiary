import { z } from 'zod';

import { providerId } from '#config/fields.mjs';
import { repairModels } from '#config/sections/merge-queue.mjs';

// Only the first row of a fix carries its result. Other models and the
// author's fallback share the target, so their cost counts exactly once.
export const fixUsage = z.strictObject({
  target: repairModels.element,
  passed: z.boolean().optional(),
  ms: z.int().nonnegative(),
  provider: providerId.optional(),
  accountId: z.string().min(1).max(200).nullable().optional(),
});
