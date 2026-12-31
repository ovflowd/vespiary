/** Before the queue starts a fix for a red required check, Vespiary finds out
 * why, as after a landing: a bill or a machine is for a person, a lost runner or
 * an outage gets the checks run once more, and only broken code gets a fix. */

import { MINUTE_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { reasonOf } from '#git/ci/client.mjs';
import { github } from '#git/ci/github.mjs';
import { logsOf, smallModel } from '#git/ci/repair.mjs';
import { stepReaders } from '#git/ci/step-reads.mjs';
import { CI_REPAIR, LIMITS } from '#services/ci-repair-limits.mjs';
import { answerOf, causePrompt } from '#services/ci-repair-prompts.mjs';
import { WAIT_MS } from '#services/ci-repair-work.mjs';
import { failureKey } from '#services/ci-repair.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { hostDeps } from '../host-deps.mjs';
import { edit } from './edit-entry.mjs';
import { fixLimit, fixesOf } from './entry-work.mjs';
import { failedGate } from './evidence.mjs';
import { wantsFix } from './notify.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { CauseJob } from '#services/ci-cause.mjs' */
/** @import { CiHost, StepJob, StepRun } from '#git/ci/types.d.ts' */
/** @import { Entry, Lane } from './merge.mjs' */
/** @import { Policy } from './retry.mjs' */

/** What a person reads when no fix starts. */
export const WHY = {
  account:
    'GitHub says it needs a payment, a sign-in or a secret. Fix that, then retry this entry',
  machine:
    'The machine that ran it misses something. Repair the machine, then retry this entry',
  same: 'GitHub was not asked to run it again. Run it again on GitHub, then retry this entry',
  release:
    'A node of another Vespiary release held the search back for six hours. Update or remove it, then choose Queue fix or Retry',
  again:
    'It failed again after Vespiary ran it once more. Check it on GitHub, then retry this entry',
  unsure: 'Vespiary could not find out why. Choose Queue fix or Retry',
  causes: `Vespiary already looked for ${LIMITS.causes} causes in this project today. Choose Queue fix or Retry`,
  day: `CI repairs used up the ${LIMITS.day} jobs a day of this project. Choose Queue fix or Retry`,
  late: 'Vespiary waited six hours to find out why. Check the nodes and the GitHub account, then choose Queue fix or Retry',
  start:
    'Vespiary could not start a job to find out why. Check the models and accounts, then retry this entry',
};
const LOOKING = 'Vespiary is finding out why';
/** @typedef {keyof typeof WHY} Told */
/** @typedef {'code'|'repeat'|Told} Outcome */
/** @typedef {StepJob & {run:StepRun}} Red A failed job of the required check */

/** @param {CauseJob} job - Finished job that looked
 * @returns {Outcome} What it found. Only its word for broken code starts a fix */
function judge({ report, jobs, logless }) {
  const found = new Set();
  for (let i = 0; i < jobs; i++) {
    const answer = answerOf(report, i + 1);
    const blind =
      answer?.verdict === 'code' && !answer.seen && logless.includes(i);
    found.add(!answer || blind ? 'unsure' : answer.verdict);
  }
  const person = /** @type {const} */ (['account', 'machine']).find(told =>
    found.has(told)
  );
  if (person) {
    return person;
  }
  if (found.has('code')) {
    return 'code';
  }
  return found.has('flaky') ? 'repeat' : 'unsure';
}

/** @param {ReturnType<typeof stepReaders>} readers - GitHub
 * @param {string} commit - Candidate
 * @param {string} check - Name of the required check
 * @returns {Promise<Red[]|null>} Its failed jobs, null while a run that may
 * still bring one goes on */
async function redJobs(readers, commit, check) {
  const { runs, running } = await readers.at(commit);
  const red = [];
  for (const run of runs.filter(item => item.failing)) {
    const jobs = await readers.jobs(run);
    const own = jobs.filter(job => job.failing && job.name === check);
    red.push(...own.map(job => ({ ...job, run })));
  }
  return !red.length && running ? null : red;
}

/** Ask GitHub, and where it does not say why, start the job that reads the log.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Project
 * @param {{lane:Lane,entry:Entry,check:string,over?:'causes'|'day'}} failure - Red candidate
 * @returns {Promise<Outcome|'looking'|undefined>} What is known now */
async function look(ctx, project, { lane, entry, check, over }) {
  const context = {
    services: ctx.services,
    host: hostDeps(ctx),
    log: ctx.log,
  };
  const host = await (ctx.ciHost ?? github)(context, project);
  const readers = stepReaders(host);
  const sha = String(entry.candidate);
  const red = await redJobs(readers, sha, check);
  if (!red) {
    return;
  }
  const causes = [];
  for (const { id, ran } of red) {
    const cause = await readers.cause({ id, ran });
    causes.push(cause);
  }
  if (causes.includes('billing')) {
    return 'account';
  }
  if (red.length && causes.every(cause => cause === 'runner')) {
    return 'repeat';
  }
  if (!red.length) {
    return 'unsure';
  }
  return over ?? startLook(ctx, project, { lane, entry, host, red });
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Project
 * @param {{lane:Lane,entry:Entry,host:CiHost,red:Red[]}} failure - What to look at
 * @returns {Promise<'looking'|'start'>} Whether the job is queued */
async function startLook(ctx, project, { lane, entry, host, red }) {
  const sha = String(entry.candidate);
  const records = red.map(({ id, run }) => ({
    id: String(id),
    jobId: id,
    runId: run.id,
    attempt: run.attempt,
  }));
  const logs = await logsOf(host, records);
  const steps = [];
  for (const [i, { name, run }] of red.entries()) {
    const workflow = await stepReaders(host).workflow(run);
    const record = { workflow, job: name, sha };
    const log = logs.get(failureKey(records[i])) ?? null;
    steps.push({ record, log });
  }
  // Without it the job still has the log.
  const changes = await host
    .diff(String(entry.base), sha)
    .catch(() => /** @type {null} */ (null));
  const target = await smallModel(
    { services: ctx.services, host: hostDeps(ctx) },
    project
  );
  try {
    const job = await ctx.services.queue.enqueue(
      {
        project: project.id,
        title: `Find out why ${red[0].name} is red`.slice(0, 200),
        prompt: causePrompt({
          sha,
          steps: /** @type {Parameters<typeof causePrompt>[0]['steps']} */ (
            steps
          ),
          changes,
        }),
        ...target,
        mode: 'ro',
        baseRef: sha,
        priority: 100,
        maxAttempts: 1,
        metadata: {
          ciEntry: entry.id,
          ciBranch: qualifiedBranchName(lane.base),
          ciJobs: red.length,
          ciLogless: steps.flatMap(({ log }, i) => (log === null ? [i] : [])),
        },
      },
      { by: CI_REPAIR }
    );
    /** @type {NonNullable<Entry['ciCause']>} */ (entry.ciCause).job = job.id;
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }
    ctx.log.warn({ reason: reasonOf(error) }, 'Could not look for a CI cause');
    return 'start';
  }
  return 'looking';
}

/** Required CI is read in many places, so its message is what they share. Only
 * what fails while the queue may fix it is looked into, never what failed before.
 * @param {Entry} entry - Work that just failed
 * @param {{reason:string,error:unknown,policy:Policy,now:number}} failure - Why,
 * under which settings and when */
export function markRed(entry, { reason, error, policy, now }) {
  entry.checkFailed =
    Boolean(failedGate(error)) ||
    /Required CI failed/.test(reason) ||
    undefined;
  entry.ciCause =
    policy.queueFixOnFailure && /Required CI failed: /.test(reason)
      ? { since: now, reason }
      : undefined;
}

/** @param {ModuleContext} ctx - Leader
 * @param {CauseJob} job - Job that looks, or looked
 * @param {number} held - Until when somebody paused
 * @returns {Promise<Outcome|'looking'>} What it says by now */
async function follow(ctx, job, held) {
  const { id, active, gaveUp, idleSince } = job;
  const by = CI_REPAIR;
  if (gaveUp) {
    // Without this somebody could resume it after the answer is given.
    await ctx.services.queue.cancel(id, {
      by,
      reason: 'Its attempts are used up',
    });
  }
  if (!active) {
    return job.report ? judge(job) : 'unsure';
  }
  const waited =
    idleSince === null ? 0 : ctx.clock.now() - Math.max(idleSince, held);
  if (waited < WAIT_MS) {
    return 'looking';
  }
  const reason = 'No node worked on it within six hours';
  await ctx.services.queue.cancel(id, { by, reason });
  return 'late';
}

/** One step towards the cause of one failed entry.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Project
 * @param {{lane:Lane,entry:Entry}} work - Failed entry with `ciCause`
 * @returns {Promise<Outcome|'looking'|undefined>} What is known now */
async function find(ctx, project, { lane, entry }) {
  const cause = /** @type {NonNullable<Entry['ciCause']>} */ (entry.ciCause);
  const now = ctx.clock.now();
  // Once a minute, however often the queue passes: it asks GitHub and the store.
  if (now - (cause.looked ?? 0) < MINUTE_MS) {
    return;
  }
  cause.looked = now;
  const { blocked, paused, job, over } = await ctx.services.ci.cause(project, {
    entry: entry.id,
    since: cause.since,
    branch: qualifiedBranchName(lane.base),
    job: cause.job,
  });
  if (blocked) {
    cause.blocked ??= now;
    entry.reason = `${cause.reason}. ${blocked}`;
    return now - cause.blocked >= WAIT_MS ? 'release' : undefined;
  }
  // Waiting does not count while nothing may be looked for.
  if (paused) {
    cause.idle = true;
    return;
  }
  if (cause.idle || cause.blocked) {
    delete cause.idle;
    delete cause.blocked;
    cause.held = now;
    entry.reason = cause.reason;
  }
  const held = cause.held ?? 0;
  if (job) {
    cause.job = job.id;
    return follow(ctx, job, held);
  }
  if (now - Math.max(cause.since, held) >= WAIT_MS) {
    return 'late';
  }
  const check = /Required CI failed: (.+)/.exec(cause.reason)?.[1] ?? '';
  return look(ctx, project, { lane, entry, check, over });
}

/** @param {ModuleContext} ctx - Leader
 * @param {{lane:Lane,entry:Entry}} work - Failed entry
 * @param {Outcome|'looking'} outcome - What is known now
 * @returns {boolean} Whether a fix may start */
function settle(ctx, { lane, entry }, outcome) {
  const cause = /** @type {NonNullable<Entry['ciCause']>} */ (entry.ciCause);
  if (outcome === 'looking') {
    entry.reason = `${cause.reason}. ${LOOKING}`;
    return false;
  }
  if (outcome === 'code') {
    cause.verdict = 'code';
    entry.reason = cause.reason;
    return true;
  }
  // Where the reviewed commit is the candidate, nothing builds it anew, so
  // GitHub would not run it again.
  if (outcome === 'repeat' && !entry.ciRepeated && !entry.direct) {
    const at = ctx.clock.now();
    const index = lane.entries.indexOf(entry);
    edit(
      lane.entries,
      { action: 'retry', id: entry.id },
      { by: 'merge-queue', at }
    );
    lane.entries[index].ciRepeated = entry.candidate;
    return false;
  }
  cause.verdict = 'told';
  entry.needsPerson = true;
  let told = outcome;
  if (told === 'repeat') {
    const ran = !entry.direct && entry.ciRepeated !== entry.candidate;
    told = ran ? 'again' : 'same';
  }
  entry.reason = `${cause.reason}. ${WHY[told]}`;
  return false;
}

/** Look after the failed entries whose required check is red.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Project
 * @param {Lane} lane - Leased queue, changed here
 * @param {{policy:Policy,stopped:Entry[]}} options - Queue settings, and where
 * to add those found to have broken code just now, which may get a fix */
export async function findCauses(ctx, project, lane, { policy, stopped }) {
  const searching = lane.entries.filter(
    entry => entry.state === 'failed' && entry.ciCause && !entry.ciCause.verdict
  );
  for (const entry of searching) {
    const fixable =
      wantsFix(entry, policy) && fixesOf(lane, entry) < fixLimit(entry, policy);
    if (!fixable) {
      // Somebody took over, or the queue may not fix it for now.
      const cause = /** @type {NonNullable<Entry['ciCause']>} */ (
        entry.ciCause
      );
      cause.idle = true;
      if (entry.reason?.endsWith(LOOKING) || cause.blocked) {
        entry.reason = cause.reason;
        delete cause.blocked;
      }
      continue;
    }
    let fix = false;
    try {
      const outcome = await find(ctx, project, { lane, entry });
      fix = outcome !== undefined && settle(ctx, { lane, entry }, outcome);
    } catch (error) {
      // GitHub may answer later. Waiting has an end, and landing goes on.
      ctx.log.warn(
        { job: entry.id, reason: reasonOf(error) },
        'Could not look for a CI cause'
      );
    }
    if (fix) {
      stopped.push(entry);
    }
  }
}
