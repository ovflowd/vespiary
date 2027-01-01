// Which steps of a project's list may be left out of work that lands without a
// person, and what a write that loosens that has to be confirmed with.

import { isDeepStrictEqual } from 'node:util';

import { listed as oneList, shown } from '#access/sensitive.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson } from '#store/columns.mjs';
import { commandText } from '#web/lib/policy-draft.mjs';

import { moveStop } from './check-plan-records.mjs';
import {
  checkStepsSchema,
  listMark,
  queuedChecks,
  stepsOf,
} from './check-steps.mjs';

/** @import { Step } from './check-steps.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

/** @param {unknown} stored - A project's `checkSteps`
 * @returns {{steps: Step[], everything: string[]}} The steps that work may
 * land without, unseen, and what calls for every step */
function leftOutAlone(stored) {
  const list = checkStepsSchema.safeParse(stored).data;
  const steps =
    list && !list.checkAll
      ? list.steps.filter(step => step.skipAlone && step.run !== 'always')
      : [];
  return { steps, everything: list?.everything ?? [] };
}

/** @param {string} text - Of a step
 * @returns {string} It, with nothing that could pass for the prompt around it */
const plain = text =>
  scrubText(text, Infinity).replaceAll(/[“”\p{C}]/gu, '\ufffd');

/** @param {Step} step - One step
 * @returns {string} Its name and all of its commands: what a prompt cuts, its
 * reader has not seen */
function inFull({ name, command, selects, whole }) {
  const [called, text] = [name, commandText(command)].map(plain);
  const own = called === text ? `“${text}”` : `“${called}” (“${text}”)`;
  return selects && whole
    ? `${own}, which picks its tests itself and runs all of them with “${plain(commandText(whole))}”,`
    : own;
}

/** @param {string} one - Word for one
 * @param {Step[]} steps - The steps
 * @returns {string} Them, named */
const checks = (one, steps) =>
  `${one}${steps.length > 1 ? 's' : ''} ${oneList(steps.map(inFull))}`;

/** @param {Step} step - One step
 * @returns {string} Who it is: its name and command */
const leave = ({ name, command }) => JSON.stringify([name, command]);

/** @param {Step} step - One step
 * @returns {string[]|undefined} What surely runs all of it, nothing if that
 * needs a person */
const surely = step => (step.selects ? step.whole : step.command);

/** A leave is for the whole step, so a change of any field of one that keeps it
 * asks like giving it.
 *
 * @param {unknown} before - A project's `checkSteps`
 * @param {unknown} after - The ones to store
 * @returns {{said: Step[], phrases: string[]}} The steps that are asked about,
 * and what to say */
function leaveChanges(before, after) {
  const had = leftOutAlone(before);
  const has = leftOutAlone(after);
  const known = new Set(had.steps.map(leave));
  const said = has.steps.filter(
    step => !had.steps.some(old => isDeepStrictEqual(old, step))
  );
  const gained = said.filter(step => !known.has(leave(step)));
  const changed = said.filter(step => known.has(leave(step)));
  const gone =
    had.steps.length && has.steps.length
      ? had.everything.filter(pattern => !has.everything.includes(pattern))
      : [];
  const phrases = [];
  if (gained.length) {
    phrases.push(
      `let the ${checks('check', gained)} be left out of work that lands without a person`
    );
  }
  if (changed.length) {
    phrases.push(
      `change when the ${checks('check', changed)} ${changed.length > 1 ? 'run' : 'runs'} for work that lands without a person`
    );
  }
  if (gone.length) {
    const patterns = gone.map(pattern => `“${plain(pattern)}”`);
    phrases.push(
      `no longer run every check for a change of ${oneList(patterns)} in work that lands without a person`
    );
  }
  return { said, phrases };
}

/** Where nobody looks, a step runs its `whole` command if it picks its tests
 * itself, and needs a person without one. A write must not turn that off.
 *
 * @param {Record<string, any>} before - The project's overrides
 * @param {Record<string, any>} after - The ones to store
 * @param {{defaults: Parameters<typeof queuedChecks>[0], said: Step[]}} known
 * The queue's defaults, and the steps that are asked about already, whose words
 * show `whole` only with `selects`
 * @returns {string[]} What to say */
function wholeChanges(before, after, { defaults, said }) {
  const [old, next] = [before, after].map(providerOverrides => {
    const { steps } = stepsOf(
      { checks: queuedChecks(defaults, providerOverrides) },
      { providerOverrides }
    );
    return new Map(steps.map(step => [JSON.stringify(step.command), step]));
  });
  return [...next].flatMap(([key, step]) => {
    const was = old.get(key);
    const now = surely(step);
    const shows =
      step.selects &&
      step.whole &&
      said.some(one => JSON.stringify(one.command) === key);
    return !was || !now || shows || isDeepStrictEqual(surely(was), now)
      ? []
      : [
          `run “${plain(commandText(now))}” for the check ${inFull(was)} in work that lands without a person`,
        ];
  });
}

/** Only an owner on the dashboard has stopped plans tried again, so another
 * write of the list takes the stop along.
 *
 * @param {ServiceDeps} deps - Inside the write, after it
 * @param {{id: string, providerOverrides: Record<string, unknown>}} before
 * The project as it was
 * @param {boolean} [restarts] - Whether such an owner writes
 * @returns {Promise<void>} */
export async function keepStopped(deps, { id, providerOverrides }, restarts) {
  if (restarts) {
    return;
  }
  const row = await deps.store.get(
    'SELECT provider_overrides FROM projects WHERE id = ?',
    [id]
  );
  const stored = /** @type {Record<string, unknown>} */ (
    fromJson(row?.provider_overrides, {})
  );
  const marks = [providerOverrides, stored].map(overrides =>
    listMark({ providerOverrides: overrides })
  );
  await moveStop(deps, id, marks);
}

/**
 * Letting a check be left out of work that lands without a person loosens how
 * work lands, so a write that does it is confirmed with these words.
 *
 * @param {string} project - Its name
 * @param {Record<string, any>|undefined} before - Its overrides, none for a new
 * project
 * @param {Record<string, any>|undefined} after - The ones to store
 * @param {Parameters<typeof queuedChecks>[0]} [defaults] - The queue's, to
 * also look at what the other checks run
 * @returns {string|undefined} What the write newly allows, nothing if nothing
 */
export function leaveOutAloneWords(project, before, after, defaults) {
  const { said, phrases } = leaveChanges(before?.checkSteps, after?.checkSteps);
  if (defaults && before && after) {
    phrases.push(...wholeChanges(before, after, { defaults, said }));
  }
  return phrases.length
    ? `${phrases.join(', and ')} in the project ${shown(project)}`
    : undefined;
}
