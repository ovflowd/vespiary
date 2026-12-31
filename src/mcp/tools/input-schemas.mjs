import { z } from 'zod';

import { MAX_APPROVAL_WAIT_SEC } from '#api/constants.mjs';
import { enqueueSchema } from '#services/queue/enqueue.mjs';

/** Identifies an existing job in an MCP tool argument. */
export const jobId = z.string().min(1).max(100);

/** What a new job waits for before it starts. */
export const waitInput = {
  depends_on: enqueueSchema.shape.dependsOn.describe(
    'jobs of this project that must succeed first'
  ),
  start_after: enqueueSchema.shape.startAfter.describe(
    'landed: also wait until the work of the depends_on jobs is on the branch, and start from that new state'
  ),
};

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
