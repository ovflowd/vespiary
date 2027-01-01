import { createAuditService } from '../audit.mjs';
import { standingReasons } from '../standing-approvals.mjs';
import { consolidate, findingKey } from './consolidation.mjs';

/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Policy,Round} from './prompts.mjs' */

/**
 * Gives the round limit a person set, which automatic grants do not count as.
 *
 * @param {Series} data - Persisted grants
 * @returns {number | undefined} The limit, or undefined
 */
const ownerLimit = data => (data.automatic ? undefined : data.roundLimit);

/**
 * Owner grants can exceed the ceiling for unattended work.
 * @param {Series} data - Persisted grants
 * @param {Policy} policy - Current settings
 * @returns {number} The number of rounds allowed
 */
export function limitFor(data, policy) {
  return (
    ownerLimit(data) ??
    Math.min(data.roundLimit ?? policy.maxRounds, policy.maxTotalRounds)
  );
}

/** @param {Policy} policy - Current settings
 * @returns {boolean} Whether Vespiary gives rounds itself and asks a person only
 * when it is stuck or at the ceiling */
export const selfExtends = policy => policy.autoExtend && policy.autoFix;

/** What a later review can repeat of each blocker: its words, and in
 * convergence mode its site, which another wording keeps.
 *
 * @param {Round} round - A review
 * @returns {string[][]} The keys of each blocker */
function blockerKeys(round) {
  const sites = round.findings?.filter(item => item.blocks) ?? [];
  return round.blockers.map((text, i) => [
    findingKey(text),
    ...(sites[i] ? [sites[i].id] : []),
  ]);
}

/** @param {Round} before - A review
 * @param {Round} after - The review of its fix
 * @returns {boolean} Whether every blocker of the first is still there */
function removedNone(before, after) {
  const left = new Set(blockerKeys(after).flat());
  return blockerKeys(before).every(keys => keys.some(key => left.has(key)));
}

/**
 * Looks for a series that is going nowhere. A blocker that keeps coming back is
 * `persistent`, which ends a person's rounds too.
 *
 * @param {Round[]} rounds - Valid verdicts in order
 * @returns {string | undefined} Why more rounds would not help, or undefined
 */
export function stuck(rounds) {
  const [first, second, latest] = rounds.slice(-3);
  if (latest) {
    if (removedNone(first, second) && removedNone(second, latest)) {
      return 'Stuck: the last two fixes removed none of the blockers.';
    }
    if (first.checksPassed === false && second.checksPassed === false) {
      return 'Stuck: checks did not pass after either of the last two fixes.';
    }
  }
  // One blocker a round is progress: the next fix can end it.
  const [start, ...since] = rounds.slice(-5).map(r => r.blockers.length);
  if (since.length === 4 && since[3] > 1 && Math.min(...since) >= start) {
    return 'Stuck: four fixes in a row did not lower the number of blockers.';
  }
}

/**
 * Stop for a root cause review even inside an existing grant.
 * @param {Round[]} rounds - Valid verdicts
 * @returns {boolean} Whether a blocker persisted
 */
export function persistent(rounds) {
  const latest = rounds.at(-1);
  if (!latest) {
    return false;
  }
  const current = blockerKeys(latest);
  const seen = new Set();
  for (const round of rounds.slice(0, -1)) {
    const fixed = new Set(
      blockerKeys(round)
        .filter((_, i) => round.responses?.[i]?.status === 'fixed')
        .flat()
    );
    for (const [id, keys] of current.entries()) {
      if (!keys.some(key => fixed.has(key))) {
        continue;
      }
      if (seen.has(id)) {
        return true;
      }
      seen.add(id);
    }
  }
  return false;
}

/**
 * Return the reason to ask the owner, or persist the grant with the next fix.
 * @param {Context} ctx - Locked series
 * @returns {Promise<string | undefined>} The reason, or undefined after queuing
 * a fix
 */
export async function roundDecision({ data, policy, deps, root }) {
  const rounds = data.history.filter(r => r.reviewedSha);
  const count = rounds.length;
  if (persistent(rounds)) {
    return 'Recurring blocker after two claimed fixes. Review the consolidated root causes.';
  }
  if (data.history.length >= (data.standingLimit ?? Infinity)) {
    return 'Standing approval round limit reached.';
  }
  const own = selfExtends(policy);
  // A person's rounds run as given. Only a blocker that keeps coming back,
  // above, ends them early.
  const given = count < (ownerLimit(data) ?? 0);
  const reason = !given && (own || data.automatic) ? stuck(rounds) : undefined;
  if (count < limitFor(data, policy)) {
    return reason;
  }
  if (count >= policy.maxTotalRounds) {
    return 'Total review round limit reached.';
  }
  if (!own) {
    return standingReasons['round-limit'];
  }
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
      .slice(-5)
      .map(r => r.blockers.length)
      .join(' → ')}. Not stuck.`,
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

/**
 * Summarises the rounds for the owner's decision.
 *
 * @param {Series} data - Current work
 * @param {boolean} another - Whether more rounds are available
 * @returns {{ type: string, trend: number[], rootCauses: string[],
 * recommendation: string }} The details of the decision request
 */
export function decisionDetails(data, another) {
  const rounds = data.history.filter(r => r.reviewedSha);
  const trend = rounds.map(r => r.blockers.length);
  const rootCauses = consolidate(rounds.at(-1)?.blockers ?? []);
  const recommendation =
    another &&
    !persistent(rounds) &&
    !stuck(rounds) &&
    !data.failures &&
    (trend.at(-1) ?? 0) <= (trend.at(-2) ?? Infinity)
      ? 'Try one more round.'
      : 'Cancel and investigate before continuing.';
  return { type: 'decision_request', trend, rootCauses, recommendation };
}
