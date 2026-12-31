import { isRepairOn } from '#services/ci-repair-limits.mjs';
import { failureKey, Refused } from '#services/ci-repair.mjs';
import { settingsFor } from '#services/ci.mjs';

import { policyFor } from '../queue/policy.mjs';
import { placeable, targets } from '../queue/repair-policy.mjs';
import { Limited, reasonOf } from './client.mjs';
import { github } from './github.mjs';
import { stepReaders } from './step-reads.mjs';
import { readOr } from './steps.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { Evidence, Facts, Want } from '#services/ci-repair.mjs' */
/** @import { CiHost, Context, StepRecord } from './types.d.ts' */

/** Logs one job gets. The names of further steps still reach it. */
const MAX_LOGS = 8;
/** Decisions in a row for one project. The next pass goes on. */
const MAX_TURNS = 10;

/** A rate limit is worth waiting for. Anything else means going on without.
 * @template T
 * @param {() => Promise<T>} read - Request
 * @returns {Promise<T|null>} Its answer */
async function optional(read) {
  try {
    const answer = await read();
    return answer;
  } catch (error) {
    if (error instanceof Limited) {
      throw error;
    }
    return null;
  }
}

/** The first model that repairs in the queue try is the cheapest the owner has.
 * @param {Context} ctx - Daemon
 * @param {Project} project - Project
 * @returns {Promise<Evidence['target']>} Who looks for the cause */
export async function smallModel(ctx, project) {
  const policy = await policyFor(ctx, project);
  const { provider, model } = await ctx.services.settings.get('swarm');
  const { models } = await targets(
    /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        services: ctx.services,
        clock: { now: ctx.host.now },
      })
    ),
    // The local model is chosen for conflicts, not for reading CI logs.
    { ...policy, localRepairModel: undefined },
    /** @type {Job} */ ({ provider, model })
  );
  const { now, any } = await placeable(ctx.services, project, models);
  // With none to run it, the job of the first one says why it is held.
  const [id, ...name] = (now[0] ?? any[0] ?? models[0]).split(':');
  return { provider: id, model: name.join(':') || undefined };
}

/** @param {CiHost} host - Read-only adapter
 * @param {Pick<StepRecord,'id'|'runId'|'attempt'|'jobId'>[]} steps - Red steps
 * @returns {Promise<Evidence['logs']>} A scrubbed excerpt per step, null without one */
export async function logsOf(host, steps) {
  const logs = new Map();
  for (const [i, step] of steps.entries()) {
    const log = await optional(async () => {
      if (step.jobId === null || i >= MAX_LOGS) {
        return null;
      }
      const jobs = await host.failures(step.runId);
      const job = jobs.find(item => item.id === step.jobId);
      return job ? host.log(job) : null;
    });
    logs.set(failureKey(step), log || null);
  }
  return logs;
}

/** @param {CiHost} host - Read-only adapter
 * @param {StepRecord} step - Red step
 * @param {string[]} workflows - Selection
 * @returns {Promise<string|null>} A scrubbed patch since its workflow last passed before */
async function changesOf(host, step, workflows) {
  const { branch, workflowId, runId, sha } = step;
  const runs = await stepReaders(host).finished(branch, workflows);
  const green = runs.find(
    run => run.workflowId === workflowId && !run.failing && run.id < runId
  );
  return green && green.sha !== sha ? host.diff(green.sha, sha) : null;
}

/** @param {Context} ctx - Daemon
 * @param {Project} project - Project
 * @param {Want} want - What the next decision needs
 * @param {Facts} facts - What GitHub says, extended */
async function ask(ctx, project, want, facts) {
  const host = await github(ctx, project);
  if (want.kind === 'landed') {
    const { key, sha, commit } = want;
    const { contains } = stepReaders(host);
    const found = await readOr(() => contains(sha, commit), false);
    facts.landed?.set(key, found);
    return;
  }
  const { steps } = want;
  const workflows = settingsFor(project)?.workflows ?? [];
  const logs = await logsOf(host, steps);
  const changes = await optional(() => changesOf(host, steps[0], workflows));
  const target = await smallModel(ctx, project);
  facts.evidence = { logs, changes, target };
}

/** @param {Context} ctx - Daemon
 * @param {Project} project - Project with the switch on */
async function repair(ctx, project) {
  const refused = new Set();
  const unread = new Set();
  const landed = new Map();
  /** @type {Facts} */
  const facts = { refused, unread, landed };
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    let want;
    try {
      want = await ctx.services.ci.repair(project.id, facts);
    } catch (error) {
      if (!(error instanceof Refused) || refused.has(error.repair)) {
        throw error;
      }
      warn(ctx, project, error.cause);
      refused.add(error.repair);
      continue;
    }
    if (!want) {
      return;
    }
    try {
      await ask(ctx, project, want, facts);
    } catch (error) {
      // Decide without it, as waiting has an end.
      warn(ctx, project, error);
      unread.add(want.key);
    }
  }
}

/** @param {Context} ctx - Daemon
 * @param {Project} project - Project
 * @param {unknown} error - What stopped its repair
 * @returns {void} */
const warn = (ctx, project, error) =>
  ctx.log?.warn(
    { projectId: project.id, reason: reasonOf(error) },
    'CI repair could not go on'
  );

/** Look after the red steps of every project that asked for it, and end what is
 * left where somebody turned that off.
 * @param {Context} ctx - Leader */
export async function repairAll(ctx) {
  const projects = await ctx.services.projects.list();
  const left = await ctx.services.ci.unfinished();
  for (const project of projects) {
    if (!isRepairOn(project) && !left.has(project.id)) {
      continue;
    }
    try {
      await repair(ctx, project);
    } catch (error) {
      warn(ctx, project, error);
    }
  }
}
