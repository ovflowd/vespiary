import { z } from 'zod';

import { can } from '#access/index.mjs';

import { DECISION_KIND } from './constants.mjs';
import { modelSchema } from './queue/model.mjs';

const reference = z
  .string()
  .regex(/^[\w:.-]+$/u)
  .max(100);
const choice = z.string().trim().min(1).max(120);
const workItem = z.strictObject({ workItem: reference });

export const decisionAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('request_clarification') }),
  workItem.extend({ type: z.literal('extend_review_cap') }),
  workItem.extend({ type: z.literal('cancel_review') }),
  z.strictObject({ type: z.literal('resume'), job: reference }),
  z.strictObject({
    type: z.literal('set_model'),
    job: reference,
    target: modelSchema.omit({ accountId: true, accountFailover: true }),
  }),
  z.strictObject({ type: z.literal('cancel'), job: reference }),
  z.strictObject({ type: z.literal('reauthorize'), connection: reference }),
  z.strictObject({ type: z.literal('accept_terms'), integration: reference }),
  workItem.extend({
    type: z.literal('land'),
    sha: z.string().regex(/^[0-9a-f]{40,64}$/u),
  }),
]);

/**
 * Tells whether a choice acts on a review loop.
 *
 * @param {z.output<typeof decisionAction> | undefined} action - Decision action
 * @returns {action is Extract<z.output<typeof decisionAction>, { type: 'cancel_review' | 'extend_review_cap' }>} Whether it does
 */
export const isReviewAction = action =>
  action?.type === 'cancel_review' || action?.type === 'extend_review_cap';

export const decisionInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  context: z.string().trim().min(1).max(12_000),
  options: z
    .array(
      z.strictObject({
        label: choice,
        consequence: z.string().trim().min(1).max(500),
        action: decisionAction.optional(),
      })
    )
    .min(2)
    .max(8),
  recommendation: choice.nullable().optional(),
  default: choice.nullable().optional(),
  expires_in: z.number().int().min(5).max(86_400).default(86_400),
  work_ref: reference.optional().describe('Job id or request id'),
});

export const decisionAnswer = z.strictObject({
  option: choice,
  note: z.string().trim().max(4000).optional(),
});

export const STALE_DECISION_MS = 60 * 60_000;
export const DECISION_OVERDUE = 'Decision overdue';

/** The orchestrator's own choice whose answer is the note. */
export const NOTE_CHOICE = 'Answer in note';

/**
 * Tells whether a choice says nothing without its note, so that an empty one
 * would only make the requester ask again.
 *
 * @param {{ label: string, action?: z.output<typeof decisionAction> }} option - Choice
 * @returns {boolean} Whether it needs a note
 */
export const needsNote = ({ label, action }) =>
  action?.type === 'request_clarification' || label === NOTE_CHOICE;

/**
 * Tells decisions with options apart from other approvals.
 *
 * @param {{kind:string}} approval - Approval category
 * @returns {boolean} Whether it is one
 */
export const isDecision = approval => approval.kind === DECISION_KIND;

/**
 * Tells whether the actor's roles allow answering decisions.
 *
 * @param {{roles:readonly string[]}} actor - Trusted roles
 * @returns {boolean} Whether they may
 */
export const mayChoose = actor => can(actor, 'decision.answer');
