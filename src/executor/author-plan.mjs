/** The checks that the author of a job leaves out of its own run, by a block at
 * the end of its last message. Only the checks that the daemon offered, and the
 * merge queue checks the work again. Whatever cannot be told runs. */

import { isProtectedPath } from '#git/queue/protected-path.mjs';
import { parseJobPlan, setsUpChecks } from '#services/check-plan.mjs';
import { matchSteps } from '#services/check-step-match.mjs';

import { gitPaths } from './check-command.mjs';

/** @import { LaunchSpec, Supervisor, AgentIo, WrapperRun } from './types.d.ts' */
/** @typedef {{run:WrapperRun,supervisor:Supervisor,output:AgentIo['output']}} Context */

/** What the risks of all that is left out may add up to, in percent, as for the
 * plan of the merge queue. */
const RISK_MAX = 10;
/** Patterns of `when` that are looked up. A step with another one runs. */
const PATTERNS_MAX = 32;

/** @param {Context} ctx - Under the wrapper's supervisor
 * @param {string} base - Commit that the job started from
 * @returns {Promise<string[]|undefined>} Files the job changed, from the root */
async function changedBy(ctx, base) {
  const changed = await gitPaths(ctx, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    '-z',
    base,
    '--',
  ]);
  const added = await gitPaths(ctx, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);
  return changed && added ? [...changed, ...added] : undefined;
}

/** A pattern that matches no file says nothing, so its step runs.
 * @param {Context} ctx - Under the wrapper's supervisor
 * @param {string[]} patterns - The `when` of the offered steps
 * @returns {Promise<Set<string>>} Those that match a file */
async function livePatterns(ctx, patterns) {
  const live = new Set();
  for (const pattern of [...new Set(patterns)].slice(0, PATTERNS_MAX)) {
    const files = await gitPaths(ctx, [
      'ls-files',
      '-z',
      '--',
      `:(glob)${pattern}`,
    ]);
    if (files?.length) {
      live.add(pattern);
    }
  }
  return live;
}

/** @typedef {NonNullable<NonNullable<LaunchSpec['gate']>['optional']>} Offered */

/** @param {Context} ctx - Under the wrapper's supervisor
 * @param {Offered} optional - What the daemon offered
 * @returns {Promise<Set<string>|undefined>} Names of the offered steps that
 * the change does not call for, if it could be read */
async function notCalledFor(ctx, { base, everything, named, steps }) {
  const paths = await changedBy(ctx, base);
  const commands = [
    ...(ctx.run.spec.gate?.commands ?? []).map(argv => argv.join(' ')),
    ...named,
  ];
  if (
    !paths ||
    paths.some(
      path => setsUpChecks(path) || isProtectedPath(path, { commands })
    )
  ) {
    return;
  }
  const match = await matchSteps(
    /** @type {any} */ ({ everything, steps }),
    paths
  );
  if (match.all) {
    return;
  }
  const live = await livePatterns(
    ctx,
    steps.flatMap(step => step.when)
  );
  return new Set(
    steps.flatMap((step, i) => {
      const { when, tests } = match.steps[i];
      const quiet = !when && step.when.every(pattern => live.has(pattern));
      // A change of its tests needs it too.
      return quiet && !tests.length ? [step.name] : [];
    })
  );
}

/** @param {Context} ctx - Under the wrapper's supervisor
 * @param {string} report - Last message of the author
 * @returns {Promise<{index:number,name:string}[]>} Commands of the gate that
 * it does without, none unless the block says so */
async function chosen(ctx, report) {
  const gate = ctx.run.spec.gate;
  const optional = gate?.optional;
  if (!gate || !optional) {
    return [];
  }
  const names = new Set(optional.steps.map(step => step.name));
  const plan = parseJobPlan(report, names);
  if (![...plan.values()].some(line => line.how === 'skip')) {
    return [];
  }
  const free = await notCalledFor(ctx, optional);
  // What ran in this launch runs again: the work has changed since.
  const ran = new Set(ctx.run.checkRuns?.map(run => run.index));
  const wanted = optional.steps
    .flatMap(({ name, index }) => {
      const line = plan.get(name);
      return line?.how === 'skip' && free?.has(name) && !ran.has(index)
        ? [{ index, name, risk: 100 - line.sure }]
        : [];
    })
    .toSorted((a, b) => a.risk - b.risk);
  let risk = 0;
  const left = wanted.filter(item => (risk += item.risk) <= RISK_MAX);
  // Something has to run.
  return left.length < gate.commands.length
    ? left.map(({ index, name }) => ({ index, name }))
    : [];
}

/** @param {Context} ctx - Under the wrapper's supervisor
 * @param {string} report - Last message of the author
 * @returns {Promise<[number,string[]][]>} The commands of the gate that this
 * round runs, with their positions; what it leaves out is kept on the run */
export async function authorSkips(ctx, report) {
  const left = await chosen(ctx, report);
  ctx.run.leftOut = left.map(item => item.name);
  if (left.length) {
    ctx.output.write(
      `[vespiary] gate leaves out ${ctx.run.leftOut.join(', ')}, as the author says\n`
    );
  }
  const skipped = new Set(left.map(item => item.index));
  return [...(ctx.run.spec.gate?.commands.entries() ?? [])].filter(
    ([index]) => !skipped.has(index)
  );
}
