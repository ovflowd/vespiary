import { z } from 'zod';

import { scrubRecord, scrubText } from '#core/scrub.mjs';

export const createApprovalSchema = z.strictObject({
  kind: z.string().trim().min(1).max(64),
  summary: z.string().trim().min(1).max(2000),
  detail: z.record(z.string(), z.unknown()).default({}),
  requesterId: z.string().optional(),
  requestedBy: z.string().trim().min(1).max(200),
  sessionId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
    .refine(
      id =>
        !/gh[pousr]_|github_pat_|glpat-|glptt-|sk-|pplx-|xox|xapp-|vsp_/i.test(
          id
        )
    )
    .refine(id => !/[A-Za-z0-9]{20}/.test(id))
    .nullable()
    .optional(),
  jobId: z.string().min(1).nullable().optional(),
  timeoutSec: z.number().int().min(5).max(86_400).optional(),
});

/**
 * Scrub agent input before it reaches the approval row or the event log. The
 * gate hook runs it too, to ask only for what an approver then sees whole.
 * @param {Pick<z.output<typeof createApprovalSchema>, 'summary'|'kind'|'detail'>} data - Validated input
 * @returns {void}
 */
export const scrubApproval = data => {
  data.summary = scrubText(data.summary, Infinity);
  data.kind = scrubText(data.kind, Infinity);
  data.detail = scrubRecord(data.detail);
};
