import { z } from 'zod';

import {
  MAX_EXTEND_ROUNDS,
  MAX_REVIEW_ROUNDS,
  PROVIDER_IDS,
} from '#config/constants.mjs';
import { effort, validEffort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';

import { accountFields } from '../queue/account.mjs';

export const triage =
  'Release blockers include security or access-control flaws, data leaks or loss, upgrade breakage, wrong results, crashes or wedges on the main path, broken builds or tests, failing checks and violations of a recorded decision. Treat stale concurrent edits requiring two tabs, simultaneous writers or a refresh coinciding with save as MINOR. Treat style, naming, rare edge hardening, extra tests and performance as MINOR follow-ups. MINOR findings never cause another round.';

const target = z
  .strictObject({
    ...accountFields,
    provider: z.enum(PROVIDER_IDS).optional(),
    model: modelId.optional(),
    effort,
  })
  .refine(
    value =>
      !value.effort ||
      (value.provider && validEffort({ ...value, provider: value.provider })),
    'Choose a compatible provider and effort'
  );

export const convergenceGuidance =
  'Assess release readiness. Block data loss, incorrect access permissions, wrong results, crashes, hangs or upgrade failures in ordinary use. Block required check failures. Block violations of a recorded decision. Missing coverage alone and defects already on the target base are follow-ups. Races requiring two tabs, simultaneous writers or precisely timed refreshes are follow-ups. Report every finding with evidence.';

export const reviewPolicy = z.strictObject({
  convergence: z.enum(['strict', 'converge']).optional(),
  autoShipWhenTriaged: z.boolean().optional(),
  softLimit: z.int().min(1).max(MAX_REVIEW_ROUNDS).optional(),
  enabled: z.boolean().optional(),
  autoExtend: z.boolean().optional(),
  maxRounds: z.int().min(1).max(MAX_REVIEW_ROUNDS).optional(),
  autoExtendRounds: z.int().min(1).max(MAX_EXTEND_ROUNDS).optional(),
  maxTotalRounds: z.int().min(1).max(MAX_REVIEW_ROUNDS).optional(),
  autoFix: z.boolean().default(true),
  autoQueue: z.boolean().default(true),
  reviewer: target.optional(),
  fix: target.optional(),
  template: z.string().trim().min(1).max(20000).optional(),
  triage: z.string().trim().min(1).max(4000).optional(),
  checks: z.string().trim().min(1).max(4000).optional(),
});

/** @import {Project,SettingsService} from '../types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/**
 * Resolve sparse overrides against the live swarm settings.
 * @param {SettingsService} settings - Instance settings
 * @param {Project} project - Job's project
 * @returns {Promise<ReturnType<typeof reviewPolicy.parse> &
 * Settings['swarm']['review']>} The review
 * settings in force
 */
export async function policyFor(settings, project) {
  const { review } = await settings.get('swarm');
  const options = reviewPolicy.parse(project.providerOverrides.review ?? {});
  return {
    ...review,
    ...options,
    enabled: options.enabled ?? review.enabled,
    maxRounds: options.maxRounds ?? review.maxRounds,
  };
}

/**
 * Enrolls when the project queues by itself or someone decided to land.
 *
 * @param {{autoQueue:boolean}} policy - Project review policy
 * @param {string|undefined} owner - Explicit land decision
 * @returns {boolean} Whether to enroll
 */
export const enrollOnApproval = (policy, owner) =>
  policy.autoQueue || Boolean(owner);
