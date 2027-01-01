import { isPlainObject } from '#config/plain-object.mjs';

/** @import {landPolicy} from '#config/sections/merge-queue.mjs' */
/** @import {Settings} from '#config/types.d.ts' */
/** @import {reviewPolicy} from '#services/review/policy.mjs' */
/** @import {z} from 'zod' */
/** @typedef {Partial<z.output<typeof reviewPolicy>>} ProjectReview */
/** @typedef {Record<string,unknown>} Values */

/** Per repair setting, the value that adds nothing to what a standing grant
 * may land: autoland after a repair off, and the others as 0.3.0 ships them.
 * They are written out, so that a release with another default moves no
 * stored queue. Their order is part of the digest. */
const repairs = {
  autoLandAfterRepair: false,
  requireLightweightReview: true,
  gateRepairAttempts: 0,
  repairModels: [],
  localRepairModel: undefined,
  regenerate: [
    {
      paths: ['package-lock.json'],
      command: ['npm', 'install', '--package-lock-only', '--ignore-scripts'],
    },
    {
      paths: ['THIRD_PARTY_NOTICES'],
      command: ['node', 'scripts/licenses.mjs', '--write'],
    },
    {
      paths: ['docs/api/openapi.json', 'docs/api.md'],
      command: ['npm', 'run', 'docs:api'],
    },
  ],
};

/** Whether and by whom a conflict is repaired. Repaired work lands under a
 * grant only with autoland after a repair on, so these count only then. */
const conflictRepairs = {
  conflicts: true,
  maxRepairAttempts: 4,
  instanceRepairModels: [],
};

/** What makes work reviewed: whether a review runs, who reviews, with which
 * instructions, and when a review approves by itself. `provider` is the one
 * that reviews where the project names none. */
const reviews = {
  enabled: true,
  convergence: 'converge',
  autoShipWhenTriaged: false,
  maxRounds: 7,
  softLimit: 4,
  reviewer: undefined,
  provider: 'codex',
  template: undefined,
  triage: undefined,
  checks: undefined,
};

/** @param {Values} values - Settings in force
 * @param {Values} neutral - Per setting, the value that is not counted
 * @returns {[string,unknown][]} The settings with another value, in the order of `neutral` */
const counted = (values, neutral) =>
  Object.keys(neutral)
    .filter(
      name => JSON.stringify(values[name]) !== JSON.stringify(neutral[name])
    )
    .map(name => [name, values[name]]);

/** A reviewer with no field set selects the same one as no reviewer.
 * @param {ProjectReview['reviewer']} reviewer - Reviewer of the project
 * @returns {ProjectReview['reviewer']} It, where it names something */
const named = reviewer =>
  Object.values(reviewer ?? {}).some(value => value !== undefined)
    ? reviewer
    : undefined;

/** The instance decides what a project leaves open: a review job without a
 * provider of its own takes the instance's `review.provider`, and without
 * that the `provider` of the swarm. The round limits only decide when a
 * triage starts, and a triage approves by itself only with
 * `autoShipWhenTriaged`.
 * @param {Settings['swarm']} swarm - Instance settings
 * @param {ProjectReview} own - Review settings of the project
 * @returns {Values} The review settings in force */
function reviewValues(swarm, own) {
  const instance = swarm.review;
  const autoShip = own.autoShipWhenTriaged ?? instance.autoShipWhenTriaged;
  return {
    enabled: own.enabled ?? instance.enabled,
    convergence: own.convergence ?? instance.convergence,
    autoShipWhenTriaged: autoShip,
    // A project's own ceiling also starts the triage sooner.
    maxRounds: autoShip
      ? Math.min(
          own.maxRounds ?? instance.maxRounds,
          own.maxTotalRounds ?? Infinity
        )
      : reviews.maxRounds,
    softLimit: autoShip
      ? (own.softLimit ?? instance.softLimit)
      : reviews.softLimit,
    reviewer: named(own.reviewer),
    provider: own.reviewer?.provider
      ? reviews.provider
      : (instance.provider ?? swarm.provider),
    template: own.template,
    triage: own.triage,
    checks: own.checks,
  };
}

/** The settings that count towards the terms of a standing grant, next to
 * those that count for every queue. Another value of one changes the terms,
 * which ends the grant. A setting at its neutral value adds nothing, so a
 * queue that never changed one keeps the terms of the release it was stored
 * by. Only a queue with standing approval has such terms: without a grant to
 * end, no queue has to start over.
 * @param {z.output<typeof landPolicy>} policy - Queue settings in force
 * @param {Settings['swarm']} swarm - Instance settings for repairs and reviews
 * @param {unknown} review - Review settings of the project
 * @param {Record<string,number>} [revisions] - Last changes to inherited rules for automatic approval
 * @returns {Values[]} One record of what counts, or nothing */
export function standingTerms(policy, swarm, review, revisions) {
  const own = /** @type {ProjectReview} */ (
    isPlainObject(review) ? review : {}
  );
  const instanceRepairModels = policy.repairModels.length
    ? []
    : (swarm.mergeQueue?.repair.models ?? []);
  const effective = reviewValues(swarm, own);
  const reviewed = counted(effective, reviews);
  const inherited = Object.entries(revisions ?? {}).filter(([key]) => {
    if (key === 'repairModels') {
      return policy.autoLandAfterRepair && !policy.repairModels.length;
    }
    if (key === 'provider') {
      return !own.reviewer?.provider;
    }
    if (
      (key === 'maxRounds' || key === 'softLimit') &&
      !effective.autoShipWhenTriaged
    ) {
      return false;
    }
    return own[/** @type {keyof ProjectReview} */ (key)] === undefined;
  });
  const revision = Math.max(0, ...inherited.map(([, version]) => version));
  const entries = [
    // Empty and unset are the same choice.
    ...counted(
      { ...policy, localRepairModel: policy.localRepairModel || undefined },
      repairs
    ),
    ...(revision ? [['swarmRevision', revision]] : []),
    ...(policy.autoLandAfterRepair
      ? counted({ ...policy, instanceRepairModels }, conflictRepairs)
      : []),
    ...(reviewed.length ? [['review', Object.fromEntries(reviewed)]] : []),
  ];
  return entries.length ? [Object.fromEntries(entries)] : [];
}
