import { createAuditService } from '../audit.mjs';
import { standingReasons } from '../standing-approvals.mjs';
import {
  consolidate,
  findingKey,
  identity,
  recurring,
} from './consolidation.mjs';

/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Policy,Round} from './prompts.mjs' */

/** @param {Series} data - Persisted grants */
const ownerLimit = data => (data.automatic ? undefined : data.roundLimit);

/** Owner grants can exceed the ceiling for unattended work.
 * @param {Series} data - Persisted grants
 * @param {Policy} policy - Current settings */
export function limitFor(data, policy) {
  return (
    ownerLimit(data) ??
    Math.min(data.roundLimit ?? policy.maxRounds, policy.maxTotalRounds)
  );
}

/** Count each cause at most once per review.
 * @param {Round[]} prior - Completed reviews
 * @param {Round} latest - Current review */
function repeated(prior, latest) {
  const counts = new Map();
  for (const round of prior) {
    for (const cause of new Set(
      round.blockers.map(text => identity(text).cause)
    )) {
      counts.set(cause, (counts.get(cause) ?? 0) + 1);
    }
  }
  return latest.blockers.some(text => counts.get(identity(text).cause) >= 2);
}

/** @param {Round[]} rounds - Valid verdicts in order */
export function convergence(rounds) {
  const latest = rounds.at(-1);
  const previous = rounds.at(-2);
  if (!previous || !latest) {
    return 'No previous review for comparison.';
  }
  if (repeated(rounds.slice(0, -1), latest)) {
    return 'A blocker class appeared for a third time.';
  }
  if (latest.blockers.length > previous.blockers.length) {
    return 'Blocker count increased.';
  }
  if (!previous.checksPassed) {
    return 'Passing fix checks were not confirmed.';
  }
  const outstanding = new Set(latest.blockers.map(findingKey));
  const fixed = previous.responses?.some(
    (response, i) =>
      response.status === 'fixed' &&
      !outstanding.has(findingKey(previous.blockers[i]))
  );
  if (!fixed) {
    return 'No previous blocker was confirmed fixed.';
  }
}

/** Stop for a root cause review even inside an existing grant.
 * @param {Round[]} rounds - Valid verdicts */
export function persistent(rounds) {
  const latest = rounds.at(-1);
  if (!latest) {
    return false;
  }
  const seen = new Set();
  for (const round of rounds.slice(0, -1)) {
    for (const id of recurring(latest.blockers, round)) {
      if (seen.has(id)) {
        return true;
      }
      seen.add(id);
    }
  }
  return false;
}

/** Return the reason to ask the owner, or persist the grant with the next fix.
 * @param {Context} ctx - Locked series */
export async function roundDecision({ data, policy, deps, root }) {
  const rounds = data.history.filter(r => r.reviewedSha);
  const count = rounds.length;
  if (persistent(rounds)) {
    return 'Recurring blocker after two claimed fixes. Review the consolidated root causes.';
  }
  if (data.history.length >= (data.standingLimit ?? Infinity)) {
    return 'Standing approval round limit reached.';
  }
  if (count < limitFor(data, policy)) {
    return data.automatic ? convergence(rounds) : undefined;
  }
  if (count >= policy.maxTotalRounds) {
    return 'Total review round limit reached.';
  }
  if (ownerLimit(data) !== undefined || !policy.autoExtend || !policy.autoFix) {
    return standingReasons['round-limit'];
  }
  const reason = convergence(rounds);
  if (reason) {
    return reason;
  }
  const limit = Math.min(
    count + policy.autoExtendRounds,
    policy.maxTotalRounds
  );
  const grant = {
    round: count,
    limit,
    reviewId: data.reviewId,
    workId: data.workId,
    reason: `Blockers ${rounds
      .slice(-2)
      .map(r => r.blockers.length)
      .join(' → ')}. At least one fixed, checks passed, no third occurrence.`,
  };
  (data.extensions ??= []).push(grant);
  data.roundLimit = limit;
  data.automatic = true;
  await createAuditService(deps).record({
    actor: 'review-autopilot',
    via: 'daemon',
    action: 'review.extended',
    target: root.id,
    data: grant,
  });
}

/** @param {Series} data - Current work
 * @param {boolean} another - Whether more rounds are available */
export function decisionDetails(data, another) {
  const rounds = data.history.filter(r => r.reviewedSha);
  const trend = rounds.map(r => r.blockers.length);
  const rootCauses = consolidate(rounds.at(-1)?.blockers ?? []);
  const recommendation =
    another &&
    !persistent(rounds) &&
    !data.failures &&
    (trend.at(-1) ?? 0) <= (trend.at(-2) ?? Infinity)
      ? 'Try one more round.'
      : 'Cancel and investigate before continuing.';
  return { type: 'decision_request', trend, rootCauses, recommendation };
}
