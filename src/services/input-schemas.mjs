import { z } from 'zod';

import { MAX_PRIORITY, MIN_PRIORITY } from './constants.mjs';

/** Opaque entity ids accepted as exclusive page boundaries. */
export const idCursor = z
  .string()
  .max(100)
  .regex(/^[a-z]+_[a-z0-9]+$/u);

/** Job and request priority: higher goes first. */
export const prioritySchema = z
  .number()
  .int()
  .min(MIN_PRIORITY)
  .max(MAX_PRIORITY);
