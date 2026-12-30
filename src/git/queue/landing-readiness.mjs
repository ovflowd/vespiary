import { NoRequiredChecks, RequiredCIFailed } from '../required-ci.mjs';
import { landingDecision, requestLanding } from './landing-decision.mjs';
import { approver, ciReady, holdGranted } from './standing-grant.mjs';

/** @import { policyFor } from './policy.mjs' */
/** @import { QueuePosition } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueuePosition} work - Checked entry
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue policy
 * @returns {Promise<string|undefined>} Who authorizes a single entry once CI allows it */
export async function readyApprover(ctx, p, work, policy) {
  const { lane, entry } = work;
  let held = false;
  let failure;
  try {
    held = await holdGranted(ctx, p, { ...work, rebuild: true }, policy);
  } catch (error) {
    if (!(error instanceof RequiredCIFailed)) {
      throw error;
    }
    failure = error;
  }
  const missing = held && entry.checksWait?.missingAt !== undefined;
  if (policy.waitForRequiredCI) {
    try {
      const ready = await ciReady(ctx, p, work, failure ?? missing);
      if (!ready) {
        entry.state = 'checking';
        return;
      }
    } catch (error) {
      // A refused standing approval can fall back to a person. Mandatory
      // checks still apply before landing with that person's approval.
      if (
        !(error instanceof NoRequiredChecks) ||
        entry.approved ||
        !entry.unproven ||
        entry.unproven !== entry.candidate
      ) {
        throw error;
      }
      await landingDecision(ctx, lane, entry);
      return;
    }
  }
  if (!missing) {
    await requestLanding(ctx, { ...work, held }, policy);
  }
  return held ? undefined : approver(lane, entry, ctx.clock.now(), policy);
}
