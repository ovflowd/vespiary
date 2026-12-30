import { MERGE_QUEUE_ACTOR } from './constants.mjs';
import { givenOn, approvalsOf, unapprove } from './entry-approvals.mjs';
import { digest } from './policy.mjs';
import { confirmed } from './repair-policy.mjs';
import { failureText } from './summary.mjs';

/** @import {Entry,Repair,RepairRequest,Pair,Attempt} from './types.d.ts' */
/** @import {Hunk} from '#executor/conflict-hunks.mjs' */
/** @import {Job} from '#services/types.d.ts' */

/** @param {Hunk} h - Conflict without its solution
 * @returns {string} Identity including both sides and surrounding lines */
const hunkKey = ({ path, base, main, incoming, before, after }) =>
  digest(JSON.stringify([path, base, main, incoming, before, after]));

/** Save the leader's replies, replacing any refused suffix of the range.
 * @param {Repair} r - Repair in progress
 * @param {Hunk[]} pending - Questions sent to this writer
 * @param {Attempt} attempt - Accepted writer
 * @param {string[]} answers - Validated replacements */
export function learn(r, pending, attempt, answers) {
  const { effective, reported, models } = attempt;
  const writer = { target: attempt.target, effective, reported, models };
  const prefix = r.pairs?.slice(0, r.prefix?.length ?? 0) ?? [];
  r.pairs = [
    ...prefix,
    ...answers.map((answer, i) => ({
      key: hunkKey(pending[i]),
      answer,
      writer,
    })),
  ];
}

/** Only a decision on this build or a grant covering it accepts its answers.
 * @param {Entry} e - Work allowed to land */
export function accept(e) {
  const r = e.repair;
  if (
    r?.pairs?.length &&
    e.candidate &&
    e.reviewedBase &&
    approvalsOf(e).every(a => givenOn(e, a))
  ) {
    e.accepted = {
      policy: r.policy,
      head: e.head,
      fork: e.reviewedBase,
      pairs: r.pairs,
    };
  }
}

/** Rebuild once without shortcuts. Keep retry budgets and decision history.
 * @param {Entry} e - Current entry
 * @param {string} why - Reason to ask the regular ladder */
export function plain(e, why) {
  unapprove(e);
  delete e.accepted;
  delete e.repair;
  delete e.integration;
  delete e.candidate;
  delete e.checks;
  delete e.checkedHead;
  delete e.checkedBase;
  delete e.checksWait;
  delete e.decisionRef;
  delete e.actor;
  delete e.reason;
  e.state = 'waiting';
  e.plain = e.head;
  e.history = [
    ...(e.history ?? []),
    `Rebuilding without saved answers. ${failureText(why)}`,
  ].slice(-20);
}

/** Match each answer once, in replay order, allowing rule-only hunks between.
 * @param {Repair} r - Replayed answers
 * @returns {boolean} Whether the executor used them on their own hunks */
export function applied(r) {
  const pairs = r.pairs ?? [];
  let i = 0;
  for (const h of r.report.hunks) {
    const pair = pairs[i];
    if (pair && h.resolution === pair.answer && hunkKey(h) === pair.key) {
      i++;
    }
  }
  return i === pairs.length;
}

/** Never mix a partially recalled range with fresh guesses.
 * @param {RepairRequest} request - Queue context
 * @param {Repair} r - Repair on this target
 * @param {Hunk[]} pending - Next round
 * @returns {Promise<string[]|undefined>} Complete positional input for replay */
export async function recall({ ctx, e, policy }, r, pending) {
  const saved = e.accepted;
  if (
    !saved ||
    e.plain === e.head ||
    saved.policy !== r.policy ||
    saved.head !== e.head ||
    saved.fork !== e.reviewedBase ||
    (!r.cheap && r.attempts.length)
  ) {
    return;
  }
  // The same conflict can occur again in a later commit of a range.
  const available = [...saved.pairs];
  const previous = r.pairs ?? [];
  const keys = pending.map(hunkKey);
  /** @type {Pair[]} */
  const pairs = [];
  for (const key of [...previous.map(p => p.key), ...keys]) {
    const same = saved.pairs.filter(p => p.key === key);
    // The target can resolve one of several equal hunks and add another, so
    // nobody knows which answer, or whose, belongs to which.
    const told = same.map(p => JSON.stringify([p.answer, p.writer]));
    if (new Set(told).size > 1) {
      return;
    }
    const index = available.findIndex(p => p.key === key);
    if (index < 0) {
      return;
    }
    const [pair] = available.splice(index, 1);
    if (policy.requireLightweightReview && !confirmed(pair.writer)) {
      return;
    }
    pairs.push(pair);
  }
  r.cheap = 'recall';
  r.stage = 'replaying';
  r.pairs = pairs;
  const writers = new Map(
    r.pairs.map(({ writer }) => [JSON.stringify(writer), writer])
  );
  r.attempts = [...writers.values()].map(writer => ({
    ...writer,
    status: 'recalled',
    id: '',
    tokens: 0,
    duration: 0,
  }));
  await ctx.services.audit.record({
    actor: MERGE_QUEUE_ACTOR.by,
    via: MERGE_QUEUE_ACTOR.by,
    action: 'merge.recall',
    target: e.id,
    data: {
      files: [...new Set(pending.map(h => h.path))],
      keys,
    },
  });
  return r.pairs.map(p => p.answer);
}

/** @param {Job} job - Completed integration
 * @returns {boolean} Whether the worker left no conflict open */
export const resolved = job =>
  !job.metadata.replay?.hunks?.some(
    (/** @type {Hunk} */ h) => h.resolution === undefined
  );
