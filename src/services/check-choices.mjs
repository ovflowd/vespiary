/** What a project checks and can leave out, as people see and change it without
 * writing the list of steps by hand. The commands stay the checks of the merge
 * queue, so nothing here can add or remove a check. */

import { isDeepStrictEqual } from 'node:util';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { onOneLine, truncate } from '#core/text.mjs';

import { tallyOf } from './check-plan-records.mjs';
import { localItem } from './check-results.mjs';
import { checkStepsSchema, listMark, stepsOf } from './check-steps.mjs';
import { policyFor as reviewPolicyFor } from './review/policy.mjs';

/** @import { Plans } from './check-plan-records.mjs' */
/** @import { Step } from './check-steps.mjs' */
/** @import { Project, Services } from './types.d.ts' */
/** @import { z } from 'zod' */

/** @typedef {Step['run']} Run */
/** `everything` if no check is ever left out.
 * @typedef {'everything'|'needed'} Level */
/** @typedef {{mode?:Level,runs?:Record<string,Run>}} Choice */
/** `skipped` counts landings that did not run it before, `wrong` the times it
 * failed although it was left out.
 * @typedef {{id:string,name:string,command:string,run:Run,alone:boolean,skipped:number,wrong:number}} CheckChoice */
/** @typedef {{mode:Level,chosen:boolean,unreadable:boolean,queue:boolean,reviewer:boolean,stopped:boolean,record:{held:number,tried:number},steps:CheckChoice[]}} CheckChoices */

const COMMAND_MAX = 300;
/** Leaves room for a number in a name of 60 characters. */
const NAME_MAX = 55;

/** @param {string} text - A name or a command of the project
 * @returns {string} It without secrets, on one line */
const shown = text =>
  truncate(onOneLine(scrubText(text, Infinity)), COMMAND_MAX);

/** What the settings of a project say about each check, and what came of
 * leaving checks out. One value of the `kv` table, however many checks.
 * @param {Pick<Services,'settings'|'kv'>} services - Settings and plans
 * @param {Project} project - Its stored settings
 * @returns {Promise<CheckChoices>} For the page and the CLI */
export async function checkChoices({ settings, kv }, project) {
  const defaults = await settings.get('mergeQueue');
  const policy = resolveQueue(defaults, project.providerOverrides);
  const list = stepsOf(policy, project);
  const review = await reviewPolicyFor(settings, project);
  const stored = /** @type {Plans|undefined} */ (
    await kv.get('checks.plans', project.id)
  );
  const plans = stored?.list ?? [];
  const items = plans.flatMap(record =>
    record.left.map(item => ({ ...item, landed: Boolean(record.landedAt) }))
  );
  const steps = list.steps.map(step => {
    const id = localItem(step.command);
    const own = items.filter(item => item.items.includes(id));
    return {
      id,
      name: shown(step.name),
      command: shown(step.command.join(' ')),
      run: step.run,
      alone: step.skipAlone && step.run !== 'always',
      // A check that ran for the landing was not left out of it.
      skipped: own.filter(item => item.landed && !item.on).length,
      wrong: own.filter(item => item.end === 'wrong').length,
    };
  });
  return {
    mode: steps.some(step => step.run !== 'always') ? 'needed' : 'everything',
    chosen: project.providerOverrides.checkSteps !== undefined,
    unreadable: Boolean(list.unreadable),
    queue:
      policy.enabled &&
      project.sourceKind === 'git' &&
      Boolean(project.pushBranches),
    reviewer: Boolean(review.enabled) && review.convergence !== 'strict',
    stopped: stored?.off?.mark === listMark(project),
    record: tallyOf(plans),
    steps,
  };
}

/** @param {string[]} command - A check
 * @param {Set<string>} taken - Names in use
 * @returns {string} A name for its step, from the command */
function nameFor(command, taken) {
  const words = scrubText(command.join(' '), Infinity)
    .replaceAll(/[^\w.-]+/g, ' ')
    .replace(/^\W+/, '');
  const base = words.slice(0, NAME_MAX).trim() || 'check';
  let name = base;
  for (let i = 2; taken.has(name); i++) {
    name = `${base} ${i}`;
  }
  return name;
}

/** @param {Project} project - Its stored settings
 * @returns {z.output<typeof checkStepsSchema>} Its list, empty if it has none
 * @throws When it has one that cannot be read, which must not be written over:
 * a newer release may have stored it */
function readList({ providerOverrides }) {
  const parsed = checkStepsSchema.safeParse(
    providerOverrides.checkSteps ?? { steps: [] }
  );
  if (!parsed.success) {
    throw conflict(
      'The list of check steps cannot be read, so every check runs. Set checkSteps of the project again, or update Vespiary.'
    );
  }
  return parsed.data;
}

/** The settings that a choice stores. Choosing to leave checks out lets every
 * check go when it matters, unless some were chosen one by one before.
 * @param {Pick<Services,'settings'>} services - Queue defaults
 * @param {Project} project - Its stored settings
 * @param {Choice} choice - The level, and checks by their id
 * @returns {Promise<Record<string,unknown>|undefined>} New overrides, nothing if
 * the choice changes nothing */
export async function chosenOverrides({ settings }, project, choice) {
  const { mode, runs = {} } = choice;
  const before = readList(project);
  const defaults = await settings.get('mergeQueue');
  const { checks } = resolveQueue(defaults, project.providerOverrides);
  const known = new Map(checks.map(command => [localItem(command), command]));
  if (Object.keys(runs).some(id => !known.has(id))) {
    throw conflict('The checks of this project changed. Load them again.');
  }
  if (before.checkAll && !mode && Object.keys(runs).length) {
    throw invalid(
      'This project checks everything. Choose to leave checks out first.'
    );
  }
  // A step whose check is gone would make the list unwritable.
  const listed = new Map(
    before.steps.flatMap(step => {
      const id = localItem(step.command);
      return known.has(id) ? [[id, step]] : [];
    })
  );
  const taken = new Set([...listed.values()].map(step => step.name));
  /** @type {(id:string,run:Run)=>void} */
  const set = (id, run) => {
    const step = listed.get(id);
    if (step) {
      // Beside `always`, `skipAlone` had no effect, so choosing another time
      // here must not start to use it.
      const first = step.run === 'always' && run !== 'always';
      listed.set(id, { ...step, run, ...(first && { skipAlone: false }) });
    } else if (run !== 'always') {
      const command = /** @type {string[]} */ (known.get(id));
      const name = nameFor(command, taken);
      taken.add(name);
      listed.set(
        id,
        checkStepsSchema.shape.steps.element.parse({
          name,
          command,
          run,
        })
      );
    }
  };
  const some = [...listed.values()].some(step => step.run !== 'always');
  if (mode === 'needed' && !some) {
    for (const id of known.keys()) {
      set(id, 'when-it-matters');
    }
  }
  for (const [id, run] of Object.entries(runs)) {
    set(id, run);
  }
  const { checkAll: was, ...list } = before;
  const steps = [...listed.values()];
  const all =
    mode === 'everything'
      ? steps.some(step => step.run !== 'always')
      : mode !== 'needed' && was;
  const next = { ...list, steps, ...(all && { checkAll: true }) };
  return isDeepStrictEqual(next, before)
    ? undefined
    : { ...project.providerOverrides, checkSteps: next };
}
