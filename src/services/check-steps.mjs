// The one list of steps of a project: each check of its merge queue, with what
// `providerOverrides.checkSteps` says about when it is needed. It comes from
// the project's settings only, never from a branch. The commands stay in
// `mergeQueue.checks`, so an older release runs all of them.
import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { listed as oneList, shown } from '#access/sensitive.mjs';
import {
  landPolicy,
  resolveQueue,
  storedPolicy,
} from '#config/sections/merge-queue.mjs';
import { invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { commandText } from '#web/lib/policy-draft.mjs';

import { validGlob } from './check-step-globs.mjs';

/** @import { Project, ServiceDeps, Services, SettingsService } from './types.d.ts' */
/** @typedef {Parameters<typeof resolveQueue>[0]} QueueDefaults */

const argv = landPolicy.shape.checks.unwrap().element;
const globs = z
  .array(
    z
      .string()
      .min(1)
      .max(255)
      .refine(
        validGlob,
        'Only * (at most twice in a name, not beside [ ]) and ** for folders'
      )
  )
  .max(32)
  .default([]);

const step = z
  .strictObject({
    // A plan names steps in lines of the form `name: skip`.
    name: z.string().regex(/^\w[\w .-]{0,59}$/),
    command: argv,
    run: z
      .enum(['always', 'when-it-matters', 'after-landing'])
      .default('always'),
    when: globs,
    subset: argv
      .refine(
        parts => parts.filter(part => part === '{files}').length === 1,
        'Needs the argument {files} once'
      )
      .optional(),
    tests: globs,
    // The command picks the tests itself, and `whole` is the one that runs all.
    selects: z.boolean().default(false),
    whole: argv.optional(),
    ci: z.string().min(1).max(255).optional(),
    shorten: z.boolean().default(false),
    skipAlone: z.boolean().default(false),
  })
  .refine(
    value => Boolean(value.subset) === value.tests.length > 0,
    'subset and tests go together'
  );

/** @typedef {z.output<typeof step>} Step */

/**
 * @param {Step[]} steps - The listed steps
 * @param {(step: Step) => unknown} of - What must differ
 * @returns {boolean} Whether no two share it
 */
const unique = (steps, of) =>
  new Set(steps.map(value => JSON.stringify(of(value)))).size === steps.length;

export const checkStepsSchema = z.strictObject({
  everything: globs,
  // Turned off for a while: every step counts as `always`, and what was chosen
  // for each one stays for later.
  checkAll: z.boolean().optional(),
  steps: z
    .array(step)
    .max(64)
    .refine(steps => unique(steps, value => value.name), 'A name twice')
    .refine(steps => unique(steps, value => value.command), 'A command twice'),
});

/** @typedef {{everything: string[], steps: Step[], unreadable?: string}} StepList */
/** @typedef {{all: boolean, reason?: string, steps: {when: boolean, tests: string[]}[]}} StepMatch */

/**
 * @param {string[]} command - A check without an entry in the list
 * @returns {Step} It runs always and whole, as before there was a list
 */
const unlisted = command => ({
  name: command.join(' '),
  command,
  run: 'always',
  when: [],
  tests: [],
  selects: false,
  shorten: false,
  skipAlone: false,
});

/**
 * An old project, one whose list cannot be read and one that checks everything
 * get every check of the queue as a step that always runs.
 *
 * @param {{checks: string[][]}} policy - The project's queue settings
 * @param {Pick<Project,'providerOverrides'>} project - Its stored settings
 * @returns {StepList} One step for each check, in their order
 */
export function stepsOf({ checks }, { providerOverrides }) {
  const stored = providerOverrides.checkSteps;
  const parsed =
    stored === undefined ? undefined : checkStepsSchema.safeParse(stored);
  const list = parsed?.data;
  const listed = new Map(
    list?.steps.map(value => [JSON.stringify(value.command), value])
  );
  return {
    everything: list?.everything ?? [],
    steps: checks.map(command => {
      const own = listed.get(JSON.stringify(command)) ?? unlisted(command);
      return list?.checkAll ? { ...own, run: 'always' } : own;
    }),
    ...(parsed?.error && { unreadable: z.prettifyError(parsed.error) }),
  };
}

/**
 * Refuses a new list that cannot be read, or a change of it that names a
 * command the queue does not run. A list that stays as it was is not looked at,
 * so that other settings can still be saved. Nor are the commands of a new
 * project: settings taken from another one may still name a removed check.
 *
 * @param {SettingsService} settings - For the queue's defaults
 * @param {Record<string, unknown>|undefined} previous - The project's
 * overrides, none for a new project
 * @param {Record<string, unknown>} [next] - The ones to store
 */
export async function assertCheckSteps(settings, previous, next) {
  const value = next?.checkSteps;
  if (
    !next ||
    value === undefined ||
    value === null ||
    isDeepStrictEqual(value, previous?.checkSteps)
  ) {
    return;
  }
  const { steps } = parseInput(checkStepsSchema, value, 'checkSteps');
  if (!previous) {
    return;
  }
  const defaults = await settings.get('mergeQueue');
  const { checks } = resolveQueue(defaults, next);
  const run = new Set(checks.map(command => JSON.stringify(command)));
  const missing = steps.find(item => !run.has(JSON.stringify(item.command)));
  if (missing) {
    throw invalid(
      `checkSteps: the command of "${missing.name}" is not one of mergeQueue.checks, so it would never run`
    );
  }
}

/** @param {unknown} stored - A project's `checkSteps`
 * @returns {string[]} The steps that work may land without, unseen. A leave is
 * for a name and a command, so a step that gets another of either asks again */
const leftOutAlone = stored => {
  const list = checkStepsSchema.safeParse(stored).data;
  return list && !list.checkAll
    ? list.steps
        .filter(value => value.skipAlone && value.run !== 'always')
        .map(value => JSON.stringify([value.name, value.command]))
    : [];
};

/** @param {string} key - A step, as `leftOutAlone` gives it
 * @returns {string} Its name and all of its command: what a prompt cuts, its
 * reader has not seen */
const inFull = key => {
  const [name, command] = JSON.parse(key);
  const [called, text] = [name, commandText(command)].map(value =>
    scrubText(value, Infinity).replaceAll(/[“”\p{C}]/gu, '\ufffd')
  );
  return called === text ? `“${text}”` : `“${called}” (“${text}”)`;
};

/**
 * Letting a check be left out of work that lands without a person loosens how
 * work lands, so a write that does it is confirmed with these words.
 *
 * @param {string} project - Its name
 * @param {Record<string, any>|undefined} before - Its overrides, none for a new
 * project
 * @param {Record<string, any>|undefined} after - The ones to store
 * @returns {string|undefined} What the write newly allows, nothing if nothing
 */
export function leaveOutAloneWords(project, before, after) {
  const had = new Set(leftOutAlone(before?.checkSteps));
  const gained = leftOutAlone(after?.checkSteps).filter(key => !had.has(key));
  if (!gained.length) {
    return undefined;
  }
  const names = gained.map(inFull);
  return `let the ${names.length > 1 ? 'checks' : 'check'} ${oneList(names)} be left out of work that lands without a person in the project ${shown(project)}`;
}

/**
 * A leave is for a check that the queue runs. A step whose command is no longer
 * one loses it, so that adding the command again asks again.
 *
 * @param {QueueDefaults} defaults - The queue's defaults
 * @param {Record<string, any>|undefined} overrides - A project's
 * @returns {Record<string, any>|undefined} They, without such a leave
 */
function withoutGoneLeaves(defaults, overrides) {
  const stored = overrides?.checkSteps;
  const steps = checkStepsSchema.safeParse(stored).data?.steps;
  if (!overrides || !steps?.some(value => value.skipAlone)) {
    return overrides;
  }
  let run = new Set();
  try {
    const { checks } = resolveQueue(defaults, {
      land: storedPolicy(overrides.land),
      mergeQueue: storedPolicy(overrides.mergeQueue),
    });
    run = new Set(checks.map(command => JSON.stringify(command)));
  } catch {
    // Settings that nobody can read keep no leave.
  }
  const gone = steps.map(
    value => value.skipAlone && !run.has(JSON.stringify(value.command))
  );
  if (!gone.includes(true)) {
    return overrides;
  }
  const kept = stored.steps.map(
    (/** @type {object} */ value, /** @type {number} */ i) =>
      gone[i] ? { ...value, skipAlone: false } : value
  );
  return { ...overrides, checkSteps: { ...stored, steps: kept } };
}

/** @param {SettingsService} settings - For the queue's defaults
 * @param {{ providerOverrides?: Record<string, any> }} data - About to be
 * stored for a project */
export async function dropGoneLeavesOf(settings, data) {
  if (data.providerOverrides) {
    const defaults = await settings.get('mergeQueue');
    data.providerOverrides = withoutGoneLeaves(
      defaults,
      data.providerOverrides
    );
  }
}

/** The queue's defaults can drop a check of projects that list none themselves.
 *
 * @param {Pick<ServiceDeps,'store'|'tx'>} deps - Inside the write
 * @param {QueueDefaults} defaults - The queue's defaults from now on */
export async function dropGoneLeaves({ store, tx }, defaults) {
  const rows = await store.all('SELECT id, provider_overrides FROM projects');
  for (const row of rows) {
    const stored = /** @type {Record<string, any>} */ (
      fromJson(row.provider_overrides, {})
    );
    const next = withoutGoneLeaves(defaults, stored);
    if (next !== stored) {
      await store.run(
        'UPDATE projects SET provider_overrides = ?, revision = revision + 1 WHERE id = ?',
        [toJson(next), row.id]
      );
      await tx.changed('project');
    }
  }
}

/** @param {unknown} before - A project's `checkSteps`
 * @param {unknown} after - The ones to store
 * @returns {boolean} Whether they differ at most in `skipAlone` */
export const sameButAlone = (before, after) => {
  const [old, next] = [before, after].map(stored => {
    const list = checkStepsSchema.safeParse(stored).data;
    return (
      list && {
        ...list,
        steps: list.steps.map(value => ({ ...value, skipAlone: false })),
      }
    );
  });
  return Boolean(old) && isDeepStrictEqual(old, next);
};

/** @param {Pick<Project,'providerOverrides'>} project - Its stored settings
 * @returns {string} Which list of steps it has */
export const listMark = ({ providerOverrides }) =>
  hash('sha256', JSON.stringify(providerOverrides.checkSteps) ?? '', 'hex');

const UNREADABLE = 'check-steps.unreadable';

/**
 * Tells once per content that a project's list cannot be read, and takes it
 * back when it can.
 *
 * @param {Pick<Services,'kv'|'eventsLog'>} services - Alerts and what was told
 * @param {Pick<Project,'id'|'name'|'providerOverrides'>} project - The project
 */
export async function tellUnreadableSteps({ kv, eventsLog }, project) {
  const stored = project.providerOverrides.checkSteps;
  const readable =
    stored === undefined || checkStepsSchema.safeParse(stored).success;
  const mark = readable
    ? undefined
    : hash('sha256', JSON.stringify(stored), 'hex');
  const told = await kv.get(UNREADABLE, project.id);
  if (told === mark) {
    return;
  }
  if (!mark) {
    await eventsLog.endAlerts(
      { kind: UNREADABLE, projectId: project.id },
      'The list of check steps can be read again'
    );
    await kv.delete(UNREADABLE, project.id);
    return;
  }
  await eventsLog.append('alert', {
    subject: { kind: 'project', id: project.id },
    data: {
      level: 'warn',
      kind: UNREADABLE,
      projectId: project.id,
      alertTitle: 'List of check steps unreadable',
      text: `Vespiary cannot read the list of check steps of ${project.name}, so it runs every check of the merge queue. Save the list again, or update Vespiary if a newer release wrote it.`,
    },
  });
  await kv.set(UNREADABLE, project.id, mark);
}
