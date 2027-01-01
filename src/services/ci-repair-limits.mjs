/**
 * What the job queue has to know about repairs of CI: whether they may run now,
 * which jobs belong to one, and how many there may be.
 */

import { z } from 'zod';

import { DAY_MS } from '#core/constants.mjs';
import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { withoutMarks } from '#core/text.mjs';
import { VERSION } from '#core/version.mjs';
import { isCauseJob, isCheckRun } from '#executor/integration-job.mjs';
import { MERGE_QUEUE_ACTOR, QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { laneBases, laneKey, policyFor } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';
import { qualifiedBranchName } from '#web/lib/queue-address.mjs';

import { getValue } from './kv.mjs';
import { byOrchestrator, lineageSources } from './queue/self-started.mjs';
import { KEEPER } from './review/followup-rules.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Project, QueueDeps, ServiceDeps, SettingsService } from './types.d.ts' */
/** @import { z as Z } from 'zod' */
/** @import { enqueueSchema } from './queue/enqueue.mjs' */

/** Creator of the jobs that look for a cause and repair it. */
export const CI_REPAIR = 'ci-repair';

/** Starts the id of a repair of a check that failed after landing. It has no
 * red step, so the pass over red steps leaves its jobs alone. */
export const LANDED = 'landed:';

/** Creators that act without being asked. */
const AUTOMATIC = new Set([CI_REPAIR, 'review-autopilot', 'review-triage']);

/** Those whose jobs end with the repair. A triage does not: without its answer
 * the review loop asks a person. What follows it does. */
export const ENDS_WITH_REPAIR = [CI_REPAIR, 'review-autopilot'];

/** Guesses, not measured: repair jobs and all jobs per repair, all jobs and
 * cause jobs per project and day, and repairs of one step in a week. */
export const LIMITS = { repairs: 2, jobs: 8, day: 16, causes: 3, week: 3 };

/** A key of its own, as an older node refuses one it does not know inside
 * `ci`. Being on no list of open settings, it is for owners with a passkey. */
export const ciRepairSchema = z.strictObject({ enabled: z.boolean() });

const BY_HAND = 'Fix it by hand, or choose Leave it';
/** What is said about a step is said once, so also tomorrow nothing starts. */
const NOT_AGAIN = `It does not try this step again, also not tomorrow. ${BY_HAND}`;
/** What a person reads when Vespiary stops, and what they can do. */
export const TOLD = {
  machine:
    'Something is missing or broken on the machine that ran it. Repair the machine, then run the step again on GitHub. If it fails again after a day, Vespiary looks once more',
  account:
    'It needs a sign-in, a permission, a secret or a payment. Fix that, then run the step again on GitHub. If it fails again after a day, Vespiary looks once more',
  unsure: `Vespiary could not find out why. ${BY_HAND}`,
  norun:
    'No new result for six hours. Run the step again on GitHub, or choose Leave it',
  tries: `This CI repair used up its ${LIMITS.repairs} repair jobs. ${BY_HAND}`,
  stopped: `Its repair was stopped before it landed. ${BY_HAND}`,
  jobs: `This CI repair used up its ${LIMITS.jobs} jobs. ${BY_HAND}`,
  late: `Vespiary waited six hours and could not go on. Check the nodes, the GitHub account and repairs that wait for a yes. ${BY_HAND}`,
  day: `CI repairs used up the ${LIMITS.day} jobs a day of this project. ${NOT_AGAIN}`,
  causes: `Vespiary already looked for ${LIMITS.causes} causes in this project today. ${NOT_AGAIN}`,
  week: `It needed a repair ${LIMITS.week} times in a week. ${BY_HAND}`,
  start: `Vespiary could not start a job for it. Check the models and accounts. ${BY_HAND}`,
};

/** @param {Pick<Project,'providerOverrides'>} project - Project
 * @returns {boolean} Whether Vespiary may repair its CI without being asked,
 * which it cannot where it does not watch */
export function isRepairOn({ providerOverrides }) {
  const { ci, ciRepair } =
    /** @type {{ci?:{observe?:boolean}|null,ciRepair?:unknown}} */ (
      providerOverrides ?? {}
    );
  const { data } = ciRepairSchema.safeParse(ciRepair);
  return data?.enabled === true && ci?.observe !== false;
}

/** A member that may lead and is of another release. It counts however long it
 * is gone, as it can come back.
 * @param {Pick<ServiceDeps,'store'>} deps - Nodes
 * @returns {Promise<Row|undefined>} Its name and version, if there is one */
export const otherReleaseNode = ({ store }) =>
  store.get(
    "SELECT name, version FROM nodes WHERE role <> 'satellite' AND version <> ? ORDER BY name LIMIT 1",
    [VERSION]
  );

/** An older member would land a repair without asking.
 * @param {Pick<ServiceDeps,'store'>} deps - Nodes
 * @returns {Promise<string|undefined>} What to do about it, if there is one */
export async function otherRelease(deps) {
  const node = await otherReleaseNode(deps);
  return node
    ? `CI repairs wait: ${withoutMarks(node.name)} runs Vespiary ${node.version}. Update it, or remove it if it is gone for good`
    : undefined;
}

/** @param {ServiceDeps & {settings:SettingsService}} deps - Settings and queues
 * @param {Project} project - Project
 * @param {string} branch - Watched branch
 * @returns {Promise<boolean>} Whether somebody paused all reviews or the
 * branch's merge queue, or a member that may lead is of another release */
export async function isRepairPaused(deps, project, branch) {
  const { review } = await deps.settings.get('swarm');
  if (review.paused) {
    return true;
  }
  const other = await otherRelease(deps);
  if (other) {
    return true;
  }
  const services = {
    settings: deps.settings,
    kv: { get: getValue.bind(null, deps) },
  };
  const policy = await policyFor({ services }, project);
  const base = laneBases(policy).find(
    name => qualifiedBranchName(name) === branch
  );
  if (!policy.enabled || base === undefined) {
    return false;
  }
  const lane = await getValue(deps, QUEUE_NAMESPACE, laneKey(project, base));
  // A queue that paused itself, as over a red branch, needs the repair.
  return lane?.paused === true && !lane.stoppedItself;
}

/** @param {Row} row - Job
 * @returns {boolean} Whether the agent of a job queued it */
const byAgent = row => String(row.created_by).startsWith('job:');

/** Pause also holds what an orchestrator continues of a repair of tests, and
 * what the agent of a repair that Vespiary started queues. Turning the clean-up off holds such a repair too, while ordinary clean-ups
 * that are queued still run.
 * @param {QueueDeps} deps - Queue
 * @param {Row} row - Queued job
 * @param {{followups?:boolean,testRepair?:boolean,selfStarted?:boolean}} metadata - Of the job
 * @returns {Promise<'review autopilot is paused'|'clean-up is off'|null|undefined>}
 * Why a clean-up has to wait, undefined for other work */
async function cleanUpHold(deps, row, metadata) {
  const { followups, testRepair, selfStarted } = metadata;
  const own = row.created_by === KEEPER;
  const theirs =
    testRepair &&
    (byOrchestrator(row.created_by) || (selfStarted && byAgent(row)));
  if (!(own && (followups || testRepair)) && !theirs) {
    return;
  }
  const { review } = await deps.settings.get('swarm');
  if (review.paused) {
    return 'review autopilot is paused';
  }
  return own && testRepair && !review.autoCleanUp ? 'clean-up is off' : null;
}

/** @param {QueueDeps} deps - Queue
 * @param {Row} row - Queued job
 * @returns {Promise<'CI repair is off'|'CI repair is paused'|'review autopilot is paused'|'clean-up is off'|null>}
 * Why a job that Vespiary started, a repair or a clean-up, has to wait */
export async function repairHold(deps, row) {
  const metadata = fromJson(row.metadata, {});
  const waits = await cleanUpHold(deps, row, metadata);
  if (waits !== undefined) {
    return waits;
  }
  const { ciRepair, ciEntry, ciBranch } = metadata;
  // Only a repair passes its mark on to what its agent queues.
  const started = AUTOMATIC.has(row.created_by) || byAgent(row);
  if (!(ciRepair || ciEntry) || !started) {
    return null;
  }
  let project;
  try {
    project = await deps.projects.get(row.project_id, { idOnly: true });
  } catch (error) {
    // Damaged settings of one project must not stop the jobs of all others.
    if (hasErrorCode(error, 'E_INVALID')) {
      return 'CI repair is off';
    }
    throw error;
  }
  // The merge queue's look for a cause (`ciEntry`) is no matter of the switch.
  if (
    ciRepair &&
    ENDS_WITH_REPAIR.includes(row.created_by) &&
    !isRepairOn(project)
  ) {
    return 'CI repair is off';
  }
  const paused = await isRepairPaused(deps, project, ciBranch);
  return paused ? 'CI repair is paused' : null;
}

/** @param {Pick<ServiceDeps,'store'|'clock'>} deps - Job store
 * @param {string} project - Project id
 * @param {string} repair - Repair
 * @returns {Promise<{jobs:number,day:number,causes:number,looks:number}>} Jobs of
 * this repair, and in the last day those of all repairs of the project, its cause
 * jobs after a landing and the merge queue's. A look dropped before it started
 * cost nothing */
export async function repairUsage({ store, clock }, project, repair) {
  const since = clock.now() - DAY_MS;
  const row = await store.get(
    `SELECT COUNT(CASE WHEN (metadata ->> 'ciRepair') = ? THEN 1 END) AS jobs,
       COUNT(CASE WHEN created_at > ? THEN 1 END) AS day,
       COUNT(CASE WHEN created_at > ? AND created_by = ? AND mode = 'ro' AND (metadata ->> 'ciRepair') IS NOT NULL THEN 1 END) AS causes,
       COUNT(CASE WHEN created_at > ? AND created_by = ? AND (metadata ->> 'ciEntry') IS NOT NULL
         AND (state <> 'cancelled' OR started_at IS NOT NULL) THEN 1 END) AS looks
     FROM jobs WHERE project_id = ?
     AND ((metadata ->> 'ciRepair') IS NOT NULL OR (metadata ->> 'ciEntry') IS NOT NULL)`,
    [repair, since, since, CI_REPAIR, since, CI_REPAIR, project]
  );
  return {
    jobs: Number(row?.jobs),
    day: Number(row?.day),
    causes: Number(row?.causes),
    looks: Number(row?.looks),
  };
}

/** @param {{jobs:number,day:number}} used - Jobs so far
 * @param {number} more - Jobs to add
 * @returns {'jobs'|'day'|undefined} The limit they would break */
export function overLimit({ jobs, day }, more) {
  if (jobs + more > LIMITS.jobs) {
    return 'jobs';
  }
  return day + more > LIMITS.day ? 'day' : undefined;
}

/** Whatever Vespiary itself does to continue, review or repeat a job of a
 * repair, or its agent starts, counts as part of it. What a person starts does
 * not, but its work still lands like that of a repair. Only the pass itself may
 * name a repair.
 * @param {QueueDeps} deps - Transaction
 * @param {string} project - Project id
 * @param {Z.output<typeof enqueueSchema>} data - New job
 * @param {string} by - Who queues it */
export async function joinRepair({ store, clock }, project, data, by) {
  const { metadata, mode = 'rw' } = data;
  if (by === CI_REPAIR) {
    return;
  }
  delete metadata.ciRepair;
  delete metadata.ciBranch;
  delete metadata.ciEntry;
  delete metadata.ciSteps;
  delete metadata.ciUnread;
  delete metadata.ciRepairWork;
  const agent = by.startsWith('job:') ? by.slice('job:'.length) : undefined;
  const sources = lineageSources(data, by);
  // The checks of the merge queue run no agent.
  if (!sources.length || isCheckRun({ createdBy: by, mode, metadata })) {
    return;
  }
  const rows = await store.all(
    `SELECT created_by, mode, metadata FROM jobs WHERE project_id = ?
     AND id IN ${sqlList(sources)} ORDER BY id`,
    [project, ...sources]
  );
  const known = rows.map(row => ({
    createdBy: row.created_by,
    mode: row.mode,
    metadata: fromJson(row.metadata, {}),
  }));
  // Its agent has read a log that anybody may have written.
  if (agent && known.some(isCauseJob)) {
    throw forbidden('A job that looks for the cause of a red step starts none');
  }
  if (known.some(source => source.metadata.ciRepairWork)) {
    metadata.ciRepairWork = true;
  }
  const source = known.find(item => item.metadata.ciRepair);
  const asked = !agent && !AUTOMATIC.has(by);
  if (!source || (asked && by !== MERGE_QUEUE_ACTOR.by)) {
    return;
  }
  const { ciRepair, ciBranch } = source.metadata;
  Object.assign(metadata, { ciRepair, ciBranch });
  if (asked) {
    return;
  }
  await store.get(`SELECT id FROM projects WHERE id = ?${forUpdate(store)}`, [
    project,
  ]);
  const used = await repairUsage({ store, clock }, project, ciRepair);
  const over = overLimit(used, 1);
  if (over) {
    throw forbidden(TOLD[over]);
  }
}
