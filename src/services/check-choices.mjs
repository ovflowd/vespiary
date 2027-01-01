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
import {
  checkStepsSchema,
  listMark,
  nameFor,
  stepsOf,
} from './check-steps.mjs';
import { suggestedFor } from './check-trials.mjs';
import { policyFor as reviewPolicyFor } from './review/policy.mjs';

/** @import { Plans, Recorded } from './check-plan-records.mjs' */
/** @import { Step } from './check-steps.mjs' */
/** @import { Suggested } from './check-trials.mjs' */
/** @import { Project, Services } from './types.d.ts' */
/** @import { z } from 'zod' */

/** @typedef {Step['run']} Run */
/** `everything` if no check is ever left out.
 * @typedef {'everything'|'needed'} Level */
/** `alone` allows leaving a check out also of work that lands unseen.
 * @typedef {{mode?:Level,runs?:Record<string,Run>,alone?:Record<string,boolean>}} Choice */
/** `skipped` counts landings that did not run it before, `wrong` the times it
 * failed although it was left out.
 * @typedef {{id:string,name:string,command:string,run:Run,alone:boolean,skipped:number,wrong:number}} CheckChoice */
/** A failure of a left-out check. `landed` is false if it was seen before the
 * change landed, `entry` is missing once its work was deleted.
 * @typedef {{check:string,at:number,entry?:string,commit:string,red?:string,landed:boolean,repair?:'running'|'landed'|'person'}} WrongChoice */
/** `suggested` are the questions that a person has not answered yet.
 * @typedef {{mode:Level,chosen:boolean,unreadable:boolean,queue:boolean,reviewer:boolean,stopped:boolean,record:{held:number,tried:number},steps:CheckChoice[],suggested:Suggested[],wrongs:WrongChoice[]}} CheckChoices */

const COMMAND_MAX = 300;
const WRONGS_SHOWN = 20;

/** @param {string} text - A name or a command of the project
 * @returns {string} It without secrets, on one line */
const shown = text =>
  truncate(onOneLine(scrubText(text, Infinity)), COMMAND_MAX);

/** @param {Recorded} item - Wrongly left out
 * @returns {WrongChoice['repair']} What Vespiary does or did about it */
function repairOf({ fix }) {
  if (fix?.end === 'told') {
    return 'person';
  }
  if (fix?.end === 'landed') {
    return 'landed';
  }
  return fix?.job && !fix.end ? 'running' : undefined;
}

/** @param {Pick<Services,'jobs'>} services - The work
 * @param {Plans['list']} plans - Of the project
 * @returns {Promise<WrongChoice[]>} The newest wrong choices */
function wrongsOf({ jobs }, plans) {
  const newest = plans
    .flatMap(record =>
      record.left
        // A trial left nothing out.
        .filter(item => item.end === 'wrong' && !item.trial)
        .map(item => ({ record, item, at: record.landedAt ?? record.at }))
    )
    .toSorted((a, b) => b.at - a.at)
    .slice(0, WRONGS_SHOWN);
  return Promise.all(
    newest.map(async ({ record: { entry, sha }, item, at }) => {
      const work = await jobs.get(entry).catch(() => undefined);
      const repair = repairOf(item);
      return {
        check: shown(item.name),
        at,
        ...(work && { entry }),
        commit: sha,
        ...(item.red && { red: item.red }),
        landed: Boolean(item.red),
        ...(repair && { repair }),
      };
    })
  );
}

/** What the settings of a project say about each check, and what came of
 * leaving checks out. One value of the `kv` table, however many checks.
 * @param {Pick<Services,'settings'|'kv'|'projects'|'jobs'>} services - Settings,
 * plans and work
 * @param {Project} project - Its stored settings
 * @returns {Promise<CheckChoices>} For the page and the CLI */
export async function checkChoices(services, project) {
  const { settings, kv } = services;
  const defaults = await settings.get('mergeQueue');
  const policy = resolveQueue(defaults, project.providerOverrides);
  const list = stepsOf(policy, project);
  const review = await reviewPolicyFor(settings, project);
  const stored = /** @type {Plans|undefined} */ (
    await kv.get('checks.plans', project.id)
  );
  const plans = stored?.list ?? [];
  const wrongs = await wrongsOf(services, plans);
  const items = plans.flatMap(record =>
    record.left.map(item => ({ ...item, landed: Boolean(record.landedAt) }))
  );
  const real = items.filter(item => !item.trial);
  const steps = list.steps.map(step => {
    const id = localItem(step.command);
    const own = real.filter(item => item.items.includes(id));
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
  const suggested = await suggestedFor(services, project, {
    policy,
    steps: list.steps,
    records: plans,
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
    suggested,
    wrongs,
  };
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

/**
 * @param {Choice} choice - What somebody chose
 * @param {Map<string,string[]>} known - The checks of the queue, by their id
 * @param {z.output<typeof checkStepsSchema>} list - The list it changes
 * @throws When it names a check that is gone, or leaves one out while the
 * project checks everything. Taking the leave away is allowed at any time.
 */
function assertChoosable({ mode, runs = {}, alone = {} }, known, list) {
  if (Object.keys({ ...runs, ...alone }).some(id => !known.has(id))) {
    throw conflict('The checks of this project changed. Load them again.');
  }
  const leaves =
    Object.keys(runs).length || Object.values(alone).includes(true);
  if (list.checkAll && !mode && leaves) {
    throw invalid(
      'This project checks everything. Choose to leave checks out first.'
    );
  }
}

/** @param {Step} step - Of the list
 * @returns {boolean} Whether it may be left out before a landing */
const leaves = step => step.run !== 'always';

/** @param {Map<string,Step>} listed - The steps, by the id of their check
 * @param {Record<string,boolean>} alone - What somebody chose
 * @param {boolean} all - Whether every check runs */
function setAlone(listed, alone, all) {
  for (const [id, on] of Object.entries(alone)) {
    const step = listed.get(id);
    if (on && (all || !step || step.run === 'always')) {
      throw invalid(
        'This check runs before every landing. Choose another time for it first.'
      );
    }
    if (step) {
      listed.set(id, { ...step, skipAlone: on });
    }
  }
}

/** The settings that a choice stores. Choosing to leave checks out lets every
 * check go when it matters, unless some were chosen one by one before. Only
 * `alone` sets `skipAlone`, never a time or the level.
 * @param {Pick<Services,'settings'>} services - Queue defaults
 * @param {Project} project - Its stored settings
 * @param {Choice} choice - The level, and checks by their id
 * @returns {Promise<Record<string,unknown>|undefined>} New overrides, nothing if
 * the choice changes nothing */
export async function chosenOverrides({ settings }, project, choice) {
  const { mode, runs = {}, alone = {} } = choice;
  const before = readList(project);
  const defaults = await settings.get('mergeQueue');
  const { checks } = resolveQueue(defaults, project.providerOverrides);
  const known = new Map(checks.map(command => [localItem(command), command]));
  // With no check left out, `checkAll` only says that a person chose it.
  const off = before.checkAll && before.steps.some(leaves);
  assertChoosable(choice, known, { ...before, checkAll: off });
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
  const some = [...listed.values()].some(leaves);
  const every =
    mode === 'needed' && !some
      ? [...known.keys()].map(
          id => /** @type {const} */ ([id, 'when-it-matters'])
        )
      : [];
  for (const [id, run] of [...every, ...Object.entries(runs)]) {
    set(id, run);
  }
  const { checkAll: was, ...list } = before;
  // Stored also where nothing is left out: no check is tried then.
  const all =
    mode === 'everything' ||
    (mode !== 'needed' && was && (off || ![...listed.values()].some(leaves)));
  setAlone(listed, alone, Boolean(all));
  const steps = [...listed.values()];
  const next = { ...list, steps, ...(all && { checkAll: true }) };
  return isDeepStrictEqual(next, before)
    ? undefined
    : { ...project.providerOverrides, checkSteps: next };
}
