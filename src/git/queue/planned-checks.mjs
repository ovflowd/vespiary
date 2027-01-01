/** What the check jobs of an entry run: every check of the queue, or what the
 * plan of its candidate keeps. Results are read by position, so whatever reads
 * them asks here. */

import { isDeepStrictEqual } from 'node:util';

import { stepsOf } from '#services/check-steps.mjs';

/** @import { Step } from '#services/check-steps.mjs' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Entry } from './types.d.ts' */
/** @import { Policy } from './retry.mjs' */

const OWN_PICK =
  'Needs you: a check picks its own tests, and no command ran all of them.';
const LEFT_OUT =
  'Needs you: a check was left out that the list keeps for work a person looks at.';

/** @param {Step} step - One step
 * @returns {string[]} The command that surely runs all of it: its own tool can
 * be changed by the work to pick nothing */
export const wholeCommand = step =>
  step.selects && step.whole ? step.whole : step.command;

/** @template {{checks?:string[][]}} T
 * @param {T} policy - Requirements of the queue
 * @param {Pick<Entry,'ran'>} e - Entry with check jobs
 * @returns {T} Them, with the commands that its check jobs ran */
export const entryPolicy = (policy, e) =>
  e.ran ? { ...policy, checks: e.ran } : policy;

/** @param {{name:string,how:string}[]} left - What a plan leaves out
 * @returns {string[]} The names of the steps it drops: of one that needs only
 * some files the queue runs all */
export const droppedOf = left =>
  left.flatMap(item => (item.how === 'only' ? [] : [item.name]));

/** @param {Step[]} steps - All steps
 * @param {string[][]} run - What the check jobs run
 * @param {Set<string>} dropped - Names of the steps that the plan drops
 * @returns {string|undefined} Why only a person may approve on these results */
function needsLook(steps, run, dropped) {
  const runs = new Set(run.map(command => JSON.stringify(command)));
  const has = /** @type {(command?:string[])=>boolean} */ (
    command => runs.has(JSON.stringify(command))
  );
  if (steps.some(step => step.selects && !has(step.whole))) {
    return OWN_PICK;
  }
  // The command of another check can stand under `whole`, so for a dropped step
  // only its own command says that it ran.
  const short = steps.some(
    step =>
      !step.skipAlone &&
      !has(step.command) &&
      (dropped.has(step.name) || !has(wholeCommand(step)))
  );
  return short ? LEFT_OUT : undefined;
}

/** @param {Pick<Entry,'plan'>} entry - Tested candidate
 * @returns {string} What the checks of this landing did without, for whoever
 * is asked about it */
export function leftOut({ plan }) {
  const names = plan?.followed ? droppedOf(plan.left) : [];
  return names.length
    ? ` Not run before landing: ${names.join(', ')}. The queue runs that after it landed.`
    : '';
}

/** Choose what the next check jobs of an entry run, and keep it on the entry.
 * A plan counts for its own candidate alone. A batch, and work without a plan,
 * run every check.
 * @param {Policy} policy - Requirements of the queue
 * @param {Project} p - Its list of steps
 * @param {Entry} e - Entry about to be checked
 * @returns {Policy} The requirements of these check jobs */
export function chooseRun(policy, p, e) {
  const { steps } = stepsOf(policy, p);
  const planned =
    !e.batch && !e.leader && e.plan?.candidate === e.candidate
      ? e.plan?.run
      : undefined;
  const run = planned ?? steps.map(wholeCommand);
  const same = isDeepStrictEqual(run, policy.checks);
  if (same) {
    delete e.ran;
  } else {
    e.ran = run;
  }
  const dropped = new Set(planned ? droppedOf(e.plan?.left ?? []) : []);
  const why = needsLook(steps, run, dropped);
  if (why) {
    e.needsLook = why;
  } else {
    delete e.needsLook;
  }
  if (e.plan) {
    e.plan.followed = Boolean(planned) && !same;
  }
  return entryPolicy(policy, e);
}
