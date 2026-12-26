import { z } from 'zod';

import { MAX_APPROVAL_WAIT_SEC } from '#api/constants.mjs';

/** Identifies an existing job in an MCP tool argument. */
export const jobId = z.string().min(1).max(100);

/** Identifies a human request thread in an MCP tool argument. */
export const requestId = z.string().min(1).max(100);

/** Identifies the approval returned by the first call to a confirmed tool. */
export const confirmationRef = z.string().min(1).max(20).optional();

/** How long a tool may wait for a human's decision, with zero for polling. */
export const approvalWait = z
  .number()
  .int()
  .min(0)
  .max(MAX_APPROVAL_WAIT_SEC)
  .default(0);
