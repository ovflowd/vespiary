/** What Vespiary does about a red step after landing: find the cause, repair the
 * code, or ask a person. Every decision is one transaction. */

import { DAY_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';

import {
  CI_REPAIR,
  isRepairOn,
  LIMITS,
  overLimit,
  repairUsage,
} from './ci-repair-limits.mjs';
import { answerOf, causePrompt, repairPrompt } from './ci-repair-prompts.mjs';
import {
  failedAgain,
  follow,
  NOT_STARTED,
  put,
  setWaiting,
  tell,
  withLockedRepairs,
} from './ci-repair-steps.mjs';
import {
  ACTOR,
  afterRepair,
  gaveUp,
  isBranchBusy,
  retire,
  WAIT_MS,
} from './ci-repair-work.mjs';
import { QUEUE_STATES } from './constants.mjs';
import { keepRepairedIssueWork } from './tasks/words.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { StepRecord } from '#git/ci/types.d.ts' */
/** @import { Project, QueueService, ServiceDeps } from './types.d.ts' */
/** @import { Deps, Step } from './ci-repair-steps.mjs' */
/** @typedef {{logs:Map<string,string|null>,changes:string|null,target:{provider:any,model?:string}}} Evidence */
/** @typedef {{evidence?:Evidence,landed?:Map<string,boolean>,refused?:Set<string>,unread?:Set<string>}} Facts What GitHub said, the repairs whose job the queue refused, and the keys of what GitHub would not say */
/** @typedef {{key:string}&({kind:'evidence',steps:StepRecord[]}|{kind:'landed',sha:string,commit:string})} Want What to ask GitHub before the next decision */
/** @typedef {{want?:Want,again?:Step[]}} Outcome */

/** Before other work. */
const PRIORITY = 100;

/** @param {Pick<StepRecord,'id'|'runId'|'attempt'>} record - Red step
 * @returns {string} The failure that evidence is about */
export const failureKey = ({ id, runId, attempt }) =>
  `${id}.${runId}.${attempt}`;

/** The queue refused a job, so the whole decision has to be made again. */
export class Refused extends Error {
  /** @param {string} repair - Repair it was for
   * @param {unknown} cause - Why */
  constructor(repair, cause) {
    super('Could not start a job of a CI repair', { cause });
    this.repair = repair;
  }
}

/** @param {Deps} deps - Transaction
 * @param {Step} step - Any step it is for
 * @param {Pick<Parameters<QueueService['enqueue']>[0],'title'|'prompt'|'mode'|'baseRef'|'provider'|'model'>} input - What it does
 * @param {Record<string,unknown>} [metadata] - What to remember with it
 * @returns {ReturnType<QueueService['enqueue']>} The queued job */
async function start(deps, { record, row }, { title, ...input }, metadata) {
  try {
    const job = await deps.queue.enqueue(
      {
        ...input,
        project: row.project_id,
        title: title.slice(0, 200),
        priority: PRIORITY,
        maxAttempts: 1,
        metadata: {
          ...metadata,
          ciRepair: row.repair,
          ciBranch: row.branch,
          // A person decides when it lands (`grant-cover.mjs`).
          ...(input.mode === 'rw' && { ciRepairWork: true }),
        },
      },
      ACTOR
    );
    await keepRepairedIssueWork(deps, job.id, {
      project: row.project_id,
      repair: row.repair,
      sha: record.sha,
    });
    return job;
  } catch (error) {
    throw isVespiaryError(error) ? new Refused(row.repair, error) : error;
  }
}

/** @param {Pick<ServiceDeps,'store'>} deps - Results
 * @param {string} id - Job
 * @returns {Promise<string>} Its report, empty without one */
export async function reportOf({ store }, id) {
  const row = await store.get('SELECT text FROM job_results WHERE job_id = ?', [
    id,
  ]);
  return String(row?.text ?? '');
}

/** Read the answer of a job that looked for the cause.
 * @param {Deps} deps - Transaction
 * @param {string} id - The job
 * @param {Step[]} steps - Steps that wait for it
 * @returns {Promise<boolean>} Whether it is still at work */
async function readCause(deps, id, steps) {
  const job = await deps.store.get(
    'SELECT id, state, metadata FROM jobs WHERE id = ?',
    [id]
  );
  if (job && QUEUE_STATES.includes(job.state) && !gaveUp(job)) {
    if (job.state !== 'queued') {
      await setWaiting(deps, steps, false);
    }
    return true;
  }
  if (job) {
    await retire(deps, job);
  }
  const { ciSteps = [], ciUnread = [] } = fromJson(job?.metadata, {});
  let text = '';
  if (job?.state === 'succeeded') {
    text = await reportOf(deps, id);
  }
  /** @param {Step} step - Step it looked at
   * @returns {string} What that means */
  const verdictOf = step => {
    const { id: row } = step.row;
    const answer = answerOf(text, ciSteps.indexOf(row) + 1);
    if (
      !answer ||
      (answer.verdict === 'code' && !answer.seen && ciUnread.includes(row))
    ) {
      return 'unsure';
    }
    return answer.verdict;
  };
  const now = deps.clock.now();
  for (const step of steps) {
    const verdict = verdictOf(step);
    await put(deps, step.row, {
      verdict,
      judged_at: now,
      cause_job: null,
      waits_since: verdict === 'code' ? now : null,
    });
  }
  for (const told of /** @type {const} */ (['machine', 'account', 'unsure'])) {
    const same = steps.filter(({ row }) => row.verdict === told);
    if (same.length) {
      await tell(deps, same, told);
    }
  }
  return false;
}

/** A person was asked to repair a machine or an account. If the step still fails
 * a day later, the answer may have been wrong or the cause another one.
 * @param {Deps} deps - Transaction
 * @param {Step} step - Step that failed again */
async function lookAgain(deps, { record, row }) {
  const now = deps.clock.now();
  const failure = { run_id: record.runId, attempt: record.attempt };
  if (row.looked_again || now - Number(row.judged_at) <= DAY_MS) {
    await put(deps, row, failure);
    return;
  }
  await put(deps, row, {
    ...failure,
    verdict: null,
    told: null,
    notice: null,
    opened_at: now,
    waits_since: now,
    looked_again: now,
  });
}

/** The next run of a step proves or disproves a guess, also late.
 * @param {Deps} deps - Transaction
 * @param {Step[]} steps - Steps of one repair */
async function checkGuesses(deps, steps) {
  const now = deps.clock.now();
  const late = [];
  for (const step of steps) {
    const { row } = step;
    const { verdict, told } = row;
    const again = failedAgain(step);
    if (verdict === 'flaky' && again) {
      await put(deps, row, {
        verdict: 'code',
        told: null,
        notice: null,
        waits_since: now,
      });
    } else if (['machine', 'account'].includes(told) && again) {
      await lookAgain(deps, step);
    } else if (
      verdict === 'flaky' &&
      !told &&
      now - Number(row.judged_at) >= WAIT_MS
    ) {
      late.push(step);
    }
  }
  if (late.length) {
    await tell(deps, late, 'norun');
  }
}

/** @param {Deps} deps - Transaction
 * @param {Project} project - Locked project
 * @param {Step[]} steps - Steps without a verdict
 * @param {Facts} facts - What GitHub said
 * @returns {Promise<Want|undefined>} What is missing for a job */
async function findCause(deps, project, steps, facts) {
  const { evidence, refused, unread } = facts;
  const [{ record, row }] = steps;
  const batch = steps.filter(step => step.record.sha === record.sha);
  const used = await repairUsage(deps, project.id, row.repair);
  const causes = used.causes >= LIMITS.causes ? 'causes' : undefined;
  const over =
    overLimit(used, 1) ??
    causes ??
    (refused?.has(row.repair) ? 'start' : undefined);
  if (over) {
    await tell(deps, batch, over);
    return;
  }
  const records = batch.map(step => step.record);
  if (!evidence || !records.every(r => evidence.logs.has(failureKey(r)))) {
    const key = failureKey(records[0]);
    return unread?.has(key)
      ? undefined
      : { kind: 'evidence', key, steps: records };
  }
  const looked = batch.map(step => ({
    ...step,
    log: evidence.logs.get(failureKey(step.record)) ?? null,
  }));
  const job = await start(
    deps,
    batch[0],
    {
      title: `Find out why CI is red on ${record.branch}`,
      prompt: causePrompt({
        sha: record.sha,
        steps: looked,
        changes: evidence.changes,
      }),
      ...evidence.target,
      mode: 'ro',
      baseRef: record.sha,
    },
    {
      ciSteps: looked.map(step => step.row.id),
      ciUnread: looked.filter(s => s.log === null).map(s => s.row.id),
    }
  );
  for (const step of batch) {
    const { runId: run_id, attempt } = step.record;
    await put(deps, step.row, {
      cause_job: job.id,
      run_id,
      attempt,
      waits_since: job.createdAt,
    });
  }
}

/** @param {Step[]} steps - Steps with broken code
 * @param {Row|undefined} last - Newest repair job there is
 * @returns {boolean} Whether somebody deleted a newer one, which must not bring
 * another */
const wasDeleted = (steps, last) =>
  steps.some(
    ({ row }) => Number(row.repaired_at ?? 0) > Number(last?.created_at ?? 0)
  );

/** @param {Deps} deps - Transaction
 * @param {Project} project - Locked project
 * @param {Step[]} steps - Steps with broken code
 * @param {Facts} facts - What GitHub said
 * @returns {Promise<Want|undefined>} What is missing for a decision */
async function repairCode(deps, project, steps, facts) {
  const [{ record, row }] = steps;
  const jobs = await deps.store.all(
    `SELECT id, project_id, state, created_at, started_at, metadata FROM jobs WHERE project_id = ? AND created_by = ?
     AND mode = 'rw' AND (metadata ->> 'ciRepair') = ? ORDER BY created_at, id`,
    [project.id, CI_REPAIR, row.repair]
  );
  const last = jobs.at(-1);
  if (wasDeleted(steps, last)) {
    await tell(deps, steps, 'stopped');
    return;
  }
  let open = steps;
  let report;
  if (last) {
    const { want, again = [] } = await afterRepair(deps, last, steps, facts);
    if (want || !again.length) {
      return want;
    }
    open = again;
    const said = await reportOf(deps, last.id);
    report = said || undefined;
  }
  const used = await repairUsage(deps, project.id, row.repair);
  const ran = jobs.filter(job => job.state !== 'cancelled' || job.started_at);
  const tries = ran.length >= LIMITS.repairs ? 'tries' : undefined;
  // Without room for its review the repair could not land.
  const over =
    tries ??
    overLimit(used, 2) ??
    (facts.refused?.has(row.repair) ? 'start' : undefined);
  if (over) {
    await tell(deps, open, over);
    return;
  }
  const { branch } = record;
  const busy = await isBranchBusy(deps, row);
  if (busy) {
    await setWaiting(deps, open, true);
    return;
  }
  const records = open.map(step => step.record);
  const job = await start(deps, steps[0], {
    title: `Fix CI on ${branch}`,
    prompt: repairPrompt({ branch, steps: records, report }),
    mode: 'rw',
    baseRef: branch,
  });
  for (const step of open) {
    const { runId: run_id, attempt } = step.record;
    await put(deps, step.row, {
      repaired_at: job.createdAt,
      run_id,
      attempt,
      waits_since: job.createdAt,
    });
  }
}

/** A wait of hours has an end, with one message and without the job that nobody
 * took.
 * @param {Deps} deps - Transaction
 * @param {Step[]} steps - Steps of one repair */
async function endWaits(deps, steps) {
  const now = deps.clock.now();
  const late = steps.filter(
    ({ row }) => row.waits_since && now - Number(row.waits_since) >= WAIT_MS
  );
  if (!late.length) {
    return;
  }
  const [{ row }] = late;
  const jobs = await deps.store.all(
    `SELECT id, created_at, available_at FROM jobs WHERE project_id = ? AND created_by = ?
     AND state = 'queued' AND (metadata ->> 'ciRepair') = ? ORDER BY id`,
    [row.project_id, CI_REPAIR, row.repair]
  );
  const waited = new Set(
    late.flatMap(step => [step.row.cause_job, Number(step.row.repaired_at)])
  );
  const mine = jobs.filter(
    ({ id, created_at: at }) => waited.has(id) || waited.has(Number(at))
  );
  // Until then a usage limit holds it, not a missing node.
  const from = Math.max(0, ...mine.map(job => Number(job.available_at)));
  if (now - from < WAIT_MS) {
    for (const step of late) {
      await put(deps, step.row, { waits_since: from });
    }
    return;
  }
  for (const { id } of mine) {
    await deps.queue.cancel(id, { ...ACTOR, reason: NOT_STARTED });
  }
  await tell(deps, late, 'late');
}

/** One look at one repair.
 * @param {Deps} deps - Transaction
 * @param {Project} project - Locked project
 * @param {Step[]} steps - Its red steps
 * @param {Facts} facts - What GitHub said
 * @returns {Promise<Want|undefined>} What is missing for a decision */
async function advance(deps, project, steps, facts) {
  const asked = Map.groupBy(
    steps.filter(({ row }) => row.cause_job),
    ({ row }) => row.cause_job
  );
  for (const [id, waiting] of asked) {
    const busy = await readCause(deps, id, waiting);
    if (busy) {
      return;
    }
  }
  await checkGuesses(deps, steps);
  const open = steps.filter(({ row }) => !row.told);
  const unknown = open.filter(({ row }) => !row.verdict);
  if (unknown.length) {
    const want = await findCause(deps, project, unknown, facts);
    // One repair is for all steps, so it waits until each has a cause.
    return want;
  }
  const code = open.filter(({ row }) => row.verdict === 'code');
  if (code.length) {
    return repairCode(deps, project, code, facts);
  }
}

/** Decide what happens next in one project. Two leaders, or one that starts
 * again, wait for each other here and see what was started.
 * @param {Deps} deps - Services
 * @param {{project:string,configOf:(project:Project)=>string|undefined}} scope - Project and what its records are about, nothing if CI is not observed
 * @param {Facts} facts - What GitHub said since the last call
 * @returns {Promise<Want|undefined>} What to ask GitHub before calling again */
export const repairPass = (deps, { project: id, configOf }, facts) =>
  withLockedRepairs(deps, id, async () => {
    const project = await deps.projects.get(id, { idOnly: true });
    const config = isRepairOn(project) ? configOf(project) : undefined;
    const steps = await follow(deps, project, config);
    for (const group of Map.groupBy(steps, s => s.row.repair).values()) {
      const want = await advance(deps, project, group, facts);
      if (want) {
        return want;
      }
      await endWaits(deps, group);
    }
  });
