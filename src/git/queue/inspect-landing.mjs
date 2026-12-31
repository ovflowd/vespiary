import { conflict, isVespiaryError } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';

import { landingTip, landingUnits } from './batch.mjs';
import { validateIntegration } from './evidence.mjs';
import { access, fetchHistory, readBase } from './land.mjs';
import { answered, askLater } from './landing-pause.mjs';
import { digest, policyFor } from './policy.mjs';
import { transient } from './retry.mjs';
import {
  assertParts,
  candidateOf,
  includesCommit,
  landingMethod,
} from './reviewed-range.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { QueuePosition, Entry, Lane } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

/** Read only the protected branch. The integration branch may already be gone.
 * An automatic decision also proves the content, as before the push.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry & {prove?:boolean}} entry - Ambiguous landing, and whether to compare its commits with the reviewed changes
 * @returns {Promise<{ tip: string; outcome: string; explanation: string; }>}
 * A verified landing outcome with the observed protected tip.
 */
export async function inspectCandidate(ctx, project, lane, entry) {
  const { prove = Boolean(entry.batch) } = entry;
  await using cleanup = new AsyncDisposableStack();
  const { options } = await access(ctx, project, cleanup, entry);
  const { source } = project;
  const { candidate } = landingTip(lane, entry);
  if (!candidate) {
    throw conflict('Missing candidate');
  }
  const tip = await readBase(source, lane.base, options);
  const exact = {
    tip,
    outcome: 'landed',
    explanation: 'The remote tip matches the candidate exactly.',
  };
  if (tip === candidate && !prove) {
    return exact;
  }
  await git(['init', '--bare', '--quiet'], options);
  await fetchHistory(options, source, lane.base, tip);
  const included = await includesCommit(options, tip, candidate);
  if (!included) {
    return {
      tip,
      outcome: 'not-landed',
      explanation:
        'The remote history excludes the candidate. Confirm no push is still in flight before requeuing.',
    };
  }
  if (prove) {
    const missing = await incomplete(ctx, project, options, { lane, entry });
    if (missing) {
      return { tip, outcome: 'not-landed', explanation: missing };
    }
  }
  if (tip === candidate) {
    return exact;
  }
  if (entry.state !== 'unknown: verify' || !entry.base || tip === entry.base) {
    throw conflict('Cannot confirm a descendant for this entry');
  }
  const advanced = await includesCommit(options, tip, entry.base);
  if (!advanced) {
    throw conflict('Remote history does not contain the recorded base');
  }
  return {
    tip,
    outcome: 'landed-descendant',
    explanation:
      'The branch advanced beyond the candidate. The tip descends from both the candidate and the recorded base. Marking it landed keeps later commits and prevents replay.',
  };
}

/** Reaching the target proves that the commits landed. It does not prove that
 * they hold the reviewed change of every member.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Pinned remote
 * @param {GitOptions} options - Repository with the target history
 * @param {QueuePosition} work - Leader of the batch
 * @returns {Promise<string|undefined>} Why the batch does not count as landed */
async function incomplete(ctx, project, options, { lane, entry }) {
  const { mergeMethod } = await policyFor(ctx, project);
  const parts = [];
  for (const item of landingUnits(lane, entry)) {
    // The settings can have changed since the integration.
    const job = await ctx.services.jobs
      .get(item.integration ?? '')
      .catch(() => null);
    const method = job?.metadata.mergeMethod;
    parts.push(
      candidateOf(item, typeof method === 'string' ? method : mergeMethod)
    );
  }
  const push = {
    expected: entry.base ?? '',
    head: landingTip(lane, entry).candidate ?? '',
  };
  try {
    await assertParts(options, project.source, push, parts);
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
      throw error;
    }
    return `The remote history contains the batch, but not every reviewed change. ${error.message}. Requeue to compare each entry with the target.`;
  }
}

/** Resolve an interrupted landing without an owner only if the target already
 * contains the tested commit.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Landing with a marker from an earlier process
 * @returns {Promise<string|null|undefined>} Remote tip that contains it, or null to ask an unreachable remote again after a pause */
export async function confirmLanding(ctx, project, lane, entry) {
  try {
    const doubtful = { ...entry, state: 'unknown: verify', prove: true };
    const { tip, outcome } = await inspectCandidate(
      ctx,
      project,
      lane,
      doubtful
    );
    answered(entry);
    return outcome === 'not-landed' ? undefined : tip;
  } catch (error) {
    // Only the text tells an outage from an expired sign-in, which needs a
    // person and so the alert.
    if (
      transient(error) &&
      transient(String(error)) &&
      askLater(entry, error, ctx.clock.now())
    ) {
      return null;
    }
    answered(entry);
    ctx.log.warn({ err: error, job: entry.id }, 'Cannot confirm a landing');
  }
}

/** Repeat every check of the evidence for one entry before its commit lands.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry that is about to land
 * @param {string} mergeMethod - History policy
 * @returns {Promise<boolean>} False if its candidate changed */
export async function current(ctx, p, e, mergeMethod) {
  const { jobs } = ctx.services;
  if (e.direct) {
    // Entries from before the upgrade can hold a rejected commit.
    if (e.head !== e.candidate || e.reworked) {
      throw conflict('Reviewed candidate changed. Retry to build a new one');
    }
    return true;
  }
  const integration = await jobs.get(e.integration ?? '');
  const fresh = { ...e };
  validateIntegration(
    integration,
    fresh,
    digest(p.source),
    landingMethod(e, mergeMethod)
  );
  return fresh.candidate === e.candidate && fresh.branch === e.branch;
}
