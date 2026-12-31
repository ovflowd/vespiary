import { z } from 'zod';

import { isGranted } from '#access/groups.mjs';
import { can, projectResource } from '#access/index.mjs';
import { PLATFORMS } from '#config/constants.mjs';
import { slug } from '#config/fields.mjs';
import { displayCommand } from '#security/call-text.mjs';

import { DECISION_KIND } from './constants.mjs';
import { modelSchema } from './queue/model.mjs';

/** @import { Principal } from '#access/groups.mjs' */

const reference = z
  .string()
  .regex(/^[\w:.-]+$/u)
  .max(100);
const choice = z.string().trim().min(1).max(120);
const workItem = z.strictObject({ workItem: reference });
const channelValues = z.strictObject({
  label: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  progress: z.boolean().optional().describe('post job and approval updates'),
  commands: z.boolean().optional().describe('accept commands like /status'),
  dm: z.boolean().optional().describe('allow direct messages'),
});

export const channelAction = z.strictObject({
  type: z.literal('connect_channel'),
  platform: z.enum(PLATFORMS),
  channel: slug.optional(),
  values: channelValues,
  // An owner's channel may have no label, or one with spaces around it.
  current: channelValues.extend({ label: z.string().optional() }).optional(),
  reason: z.string().trim().min(1).max(500),
});

/** @param {number} max - Its longest length
 * @returns {z.ZodString} Text of an agent that reads as it is stored */
const visible = max =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      text => displayCommand(text) === text,
      'must be one line without invisible characters or extra spaces'
    );

export const checksAction = z.strictObject({
  type: z.literal('add_checks'),
  project: reference,
  commands: z
    .array(z.array(visible(2048)).min(1).max(100))
    .min(1)
    .max(10),
  setup: visible(4000).optional(),
  source: visible(200),
  quote: visible(200).optional(),
});

/** What an agent may put behind a choice it words itself. */
const agentAction = z.discriminatedUnion('type', [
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

export const decisionAction = z.discriminatedUnion('type', [
  agentAction,
  channelAction,
  checksAction,
]);

/**
 * Whether the choice only counts once an owner finished its own dialog.
 * @param {z.output<typeof decisionAction> | undefined} action - Decision action
 * @returns {boolean} Whether an owner has to finish a dialog first.
 */
export const opensOwnerDialog = action =>
  action?.type === 'reauthorize' ||
  action?.type === 'accept_terms' ||
  action?.type === 'connect_channel';

/**
 * Tells whether a choice acts on a review loop.
 *
 * @param {z.output<typeof decisionAction> | undefined} action - Decision action
 * @returns {action is Extract<z.output<typeof decisionAction>, { type: 'cancel_review' | 'extend_review_cap' }>} Whether it does
 */
export const isReviewAction = action =>
  action?.type === 'cancel_review' || action?.type === 'extend_review_cap';

const decisionOption = z.strictObject({
  label: choice,
  consequence: z.string().trim().min(1).max(500),
  action: agentAction.optional(),
});

export const decisionInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  context: z.string().trim().min(1).max(12_000),
  options: z.array(decisionOption).min(2).max(8),
  recommendation: choice.nullable().optional(),
  default: choice.nullable().optional(),
  expires_in: z.number().int().min(5).max(86_400).default(86_400),
  work_ref: reference.optional().describe('Job id or request id'),
});

/** What propose_channel and propose_checks file. Vespiary words it, so no other
 * text can mislead about what the button does. */
export const proposalDecision = decisionInput.extend({
  options: z.array(
    decisionOption.extend({ action: decisionAction.optional() })
  ),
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
 * Whether a decision is a proposal of checks. Work goes on without an answer,
 * so nobody is reminded of it and it is never overdue.
 * @param {{kind:string, detail:Record<string,any>}} approval - The approval
 * @returns {boolean} Whether it proposes checks.
 */
export const isChecksProposal = ({ kind, detail }) =>
  isDecision({ kind }) &&
  Boolean(
    detail.options?.some(
      (/** @type {{action?:{type:string}}} */ { action }) =>
        action?.type === 'add_checks'
    )
  );

/** The choices that `steer` covers. Any other but `land` is for owners. */
export const STEERED_ACTIONS = new Set([
  'request_clarification',
  'extend_review_cap',
  'cancel_review',
  'resume',
  'set_model',
  'cancel',
]);

/**
 * Whether somebody may choose one option of a decision. A landing decision
 * takes the right to land for every answer, since any but yes holds the work
 * back. The rest takes `steer`, in the decision's project and in that of the
 * job the option acts on, and `manage` everywhere where either is unknown.
 *
 * @param {Principal} person - Who answers
 * @param {{ action?: { type: string } }} option - The choice
 * @param {object} where - What it is about
 * @param {{ id: string, name: string } | null} where.project - The
 * decision's project
 * @param {{ id: string, name: string } | null} [where.target] - The project of
 * the job the option names: null when that job is gone
 * @param {boolean} [where.landing] - Whether the decision is about a landing
 * @returns {boolean} Whether they may
 */
export const mayChoose = (person, { action }, { project, target, landing }) => {
  if (can(person, 'instance.owner')) {
    return true;
  }

  if (action && action.type !== 'land' && !STEERED_ACTIONS.has(action.type)) {
    return false;
  }

  const projects = target === undefined ? [project] : [project, target];

  if (landing || action?.type === 'land') {
    return projects.every(
      item =>
        item !== null &&
        can(person, 'decision.authorize', projectResource(item))
    );
  }

  return projects.every(item =>
    item ? isGranted(person, 'steer', item) : isGranted(person, 'manage', null)
  );
};
