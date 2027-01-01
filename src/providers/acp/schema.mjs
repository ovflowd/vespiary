import { z } from 'zod';

import { FALLBACK_MAX } from './constants.mjs';

/**
 * What a job keeps of the ACP adapter: the version it was handed to, and why
 * the CLI ran instead.
 */
export const acpRecord = z.strictObject({
  version: z.string().min(1).max(40).optional(),
  fallback: z.string().max(FALLBACK_MAX).optional(),
});
