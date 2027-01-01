/** Trying which checks a change could do without while every check still runs,
 * for the checks that nobody chose a time for. After enough right trials of one,
 * a person is asked once whether to leave it out. */

import { scrubText } from '#core/scrub.mjs';
import { onOneLine, truncate } from '#core/text.mjs';
import { switchedOn } from '#git/queue/orchestrator-approval.mjs';

import { countsOf } from './check-plan-records.mjs';
import { QUICK_MS, RUNS_MIN } from './check-plan.mjs';
import { localItem } from './check-results.mjs';
import { checkStepsSchema, nameFor } from './check-steps.mjs';

/** @import { PlanRecord } from './check-plan-records.mjs' */
/** @import { StepFacts } from './check-plan.mjs' */
/** @import { Step } from './check-steps.mjs' */
/** @import { Project, Services } from './types.d.ts' */

/** One value of the `kv` table for each project: by check id, what became of
 * the question. `ms` is its usual time when it was asked, `over` that the
 * notice ended as the proof was lost, `away` that it ended while the question
 * could not be put, and comes back, `no` that a person keeps the check
 * running. */
export const ASKED = 'checks.asked';
/** @typedef {Record<string,{ms?:number,over?:boolean,away?:boolean,no?:boolean}>} Asked */

/** Right trials of a check before the question. A guess. */
const TRIALS_MIN = 10;

/** @param {Step[]} steps - All steps of the project
 * @param {Pick<Project,'providerOverrides'>} project - Its stored settings
 * @returns {{list:Step[],names:Set<string>}} The steps, those that nobody chose
 * for under the name a yes would give them, and those names. None for a project
 * that checks everything, or has one check only */
export function untried(steps, { providerOverrides }) {
  const stored = checkStepsSchema.safeParse(
    providerOverrides.checkSteps ?? { steps: [] }
  ).data;
  /** @type {Set<string>} */
  const names = new Set();
  if (!stored || stored.checkAll || steps.length < 2) {
    return { list: steps, names };
  }
  const listed = new Set(stored.steps.map(step => localItem(step.command)));
  const taken = new Set(stored.steps.map(step => step.name));
  const list = steps.map(step => {
    if (listed.has(localItem(step.command))) {
      return step;
    }
    const name = nameFor(step.command, taken);
    taken.add(name);
    names.add(name);
    return { ...step, name };
  });
  return { list, names };
}

/** The list as it would be after a yes to each check that can be tried.
 * @param {ReturnType<typeof untried>} open - The checks nobody chose for
 * @param {Pick<StepFacts,'runs'|'usualMs'>[]} facts - In their order
 * @param {Asked|undefined} asked - Questions so far
 * @returns {{list:Step[],names:Set<string>}} The list, and the names of those
 * that are tried */
export function trialSteps({ list, names }, facts, asked) {
  const tried = new Set();
  const steps = list.map((step, i) => {
    const { runs, usualMs } = facts[i];
    const may =
      names.has(step.name) &&
      !asked?.[localItem(step.command)]?.no &&
      runs >= RUNS_MIN &&
      Number(usualMs) >= QUICK_MS;
    if (!may) {
      return step;
    }
    tried.add(step.name);
    return { ...step, run: /** @type {const} */ ('when-it-matters') };
  });
  return { list: steps, names: tried };
}

/** @param {PlanRecord[]} records - Of the project
 * @param {string} id - Of a check
 * @returns {number|undefined} On how many commits its trials were right, if that
 * is enough to ask and it was never wrongly left out */
export function provenBy(records, id) {
  const wrong = records.some(record =>
    record.left.some(item => item.end === 'wrong' && item.items.includes(id))
  );
  const trials = records.map(record => ({
    ...record,
    left: record.left.filter(item => item.trial),
  }));
  const { held } = countsOf(trials, [id]);
  return wrong || held < TRIALS_MIN ? undefined : held;
}

/** The question is only for where a person approves landings: elsewhere every
 * check is kept, so a yes would change nothing.
 * @param {Pick<Services,'settings'|'kv'|'projects'>} services - Rules and queues
 * @param {Project} project - The project
 * @param {{approvalMode:string}} policy - Of its queue
 * @returns {Promise<boolean>} Whether no work lands there without a person */
export async function personLands(services, project, { approvalMode }) {
  const ctx = /** @type {any} */ ({ services });
  const lane = /** @type {any} */ ({ project: project.id });
  const switched = await switchedOn(ctx, lane);
  if (approvalMode === 'automatic' || switched) {
    return false;
  }
  const keys = await services.kv.keys('merge.queue');
  for (const key of keys) {
    const stored = /** @type {any} */ (
      await services.kv.get('merge.queue', key)
    );
    if (stored?.project === project.id && stored.grant) {
      return false;
    }
  }
  return true;
}

/** @param {string} name - Of a step, which may be a whole command
 * @param {number} limit - Of its length
 * @returns {string} It without secrets, on one short line */
export const shownName = (name, limit) =>
  truncate(onOneLine(scrubText(name, Infinity)), limit);

/** @typedef {{id:string,name:string,minutes:number,held:number}} Suggested */

/** @param {Pick<Services,'settings'|'kv'|'projects'>} services - Questions and queues
 * @param {Project} project - The project
 * @param {{policy:{enabled:boolean,approvalMode:string},steps:Step[],records:PlanRecord[]}} about
 * Its checks and plans
 * @returns {Promise<Suggested[]>} The questions that wait for an answer */
export async function suggestedFor(services, project, about) {
  const { policy, steps, records } = about;
  const asked = /** @type {Asked|undefined} */ (
    await services.kv.get(ASKED, project.id)
  );
  const { list, names } = untried(steps, project);
  const found = steps.flatMap((step, i) => {
    const id = localItem(step.command);
    const own = asked?.[id];
    if (!own || own.no || !names.has(list[i].name)) {
      return [];
    }
    const held = provenBy(records, id);
    const name = shownName(step.name, 300);
    const minutes = Math.round(Number(own.ms) / QUICK_MS);
    return held ? [{ id, name, minutes, held }] : [];
  });
  // Without the queue a yes would change nothing.
  if (!found.length || !policy.enabled) {
    return [];
  }
  const may = await personLands(services, project, policy);
  return may ? found : [];
}

/** @param {Pick<Services,'kv'>} services - Where questions are kept
 * @param {string} project - Project id
 * @param {string} id - Of the check
 * @param {Asked[string]} change - What to note */
export async function noteAsked({ kv }, project, id, change) {
  await kv.transaction(async () => {
    // A missing row cannot be locked, so there is one first.
    await kv.compareAndSet(ASKED, project, undefined, {});
    const stored = /** @type {Asked|undefined} */ (
      await kv.get(ASKED, project, { lock: true })
    );
    await kv.set(ASKED, project, {
      ...stored,
      [id]: { ...stored?.[id], ...change },
    });
  });
}

/** Notes the checks for which a person chose `always` while they had no entry in
 * the list, which alone would not show that anybody chose.
 * @param {Pick<Services,'kv'|'eventsLog'>} services - Questions and notices
 * @param {Pick<Project,'id'|'providerOverrides'>} project - As it was before
 * @param {Record<string,string>} runs - The time chosen for each check, by id
 * @returns {Promise<string[]>} The ids noted now */
export async function keepRunning(services, project, runs) {
  const { id, providerOverrides } = project;
  const stored = checkStepsSchema.safeParse(
    providerOverrides.checkSteps ?? { steps: [] }
  ).data;
  const listed = new Set(stored?.steps.map(step => localItem(step.command)));
  const asked = /** @type {Asked|undefined} */ (
    await services.kv.get(ASKED, id)
  );
  const kept = Object.keys(runs).filter(
    check =>
      runs[check] === 'always' && !listed.has(check) && !asked?.[check]?.no
  );
  for (const check of kept) {
    await noteAsked(services, id, check, { no: true });
    await services.eventsLog.endAlerts(
      { kind: 'checks.suggest', projectId: id, check },
      'Answered'
    );
  }
  return kept;
}
