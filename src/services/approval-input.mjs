import { z } from 'zod';

import { scrubRecord, scrubText } from '#core/scrub.mjs';
import { editChangeSchema } from '#security/edit-change.mjs';
import { REASONS } from '#security/patterns.mjs';
import { isGateEdit } from '#web/lib/file-edits.mjs';

import { GATE_OWNER_KIND } from './constants.mjs';

/** @import { Approval } from './types.d.ts' */

/** Why nobody can say yes to a request that `lacksChange`, as a sentence
 * without its period. */
export const LACKS_CHANGE =
  'This request does not show what the edit would change, so it can only be denied. An older Vespiary asked it: make sure that the node it came from is up to date, then let the agent try again';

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

/**
 * The kind of a gate question. One about Vespiary's own administration is for
 * owners: an approver could otherwise have the orchestrator make them one. So
 * is one of the orchestrator about a security or system file. A job asks about
 * those of its repository every day.
 *
 * @param {Record<string, unknown>} detail - The question's `scope` and `why`,
 * which names every reason it asks
 * @returns {string} The kind
 */
export const gateKind = ({ scope, why }) => {
  /** @type {Set<string>} */
  const forOwners = new Set([
    REASONS.administration,
    ...(scope === 'orchestrator'
      ? [REASONS.configChange, REASONS.configEdit]
      : []),
  ]);
  const reasons = typeof why === 'string' ? why.split('; ') : [];

  return reasons.some(reason => forOwners.has(reason))
    ? GATE_OWNER_KIND
    : 'gate';
};

/**
 * Whether a request asks to edit a file without showing the change, as the
 * gate hook of an older release does. Nobody may approve such a one.
 *
 * @param {Pick<Approval, 'kind' | 'detail'>} approval - The request
 * @returns {boolean} True when it can only be denied
 */
export const lacksChange = approval =>
  isGateEdit(approval) &&
  !editChangeSchema.safeParse(approval.detail.change).success;
