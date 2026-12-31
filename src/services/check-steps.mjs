// The one list of steps of a project: each check of its merge queue, with what
// `providerOverrides.checkSteps` says about when it is needed. It comes from
// the project's settings only, never from a branch. The commands stay in
// `mergeQueue.checks`, so an older release runs all of them.
import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { landPolicy, resolveQueue } from '#config/sections/merge-queue.mjs';
import { invalid } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';

import { validGlob } from './check-step-globs.mjs';

/** @import { Project, Services, SettingsService } from './types.d.ts' */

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
