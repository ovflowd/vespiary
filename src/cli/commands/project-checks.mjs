/** `vespiary projects checks`: how the checks of a project do, and what may be
 * left out of them. */

import { invalid } from '#core/errors.mjs';

import { enc } from '../arguments.mjs';

/** @import { CommandContext } from '../types.d.ts' */

/** @param {string} option - As typed, with its value's name
 * @param {string[]} given - Each `<check>=<value>`
 * @param {{id:string,name:string,command:string}[]} steps - Of the project
 * @returns {[string,string][]} The value given for each check, by its id */
function byCheck(option, given, steps) {
  return given.map(item => {
    const at = item.lastIndexOf('=');
    const called = item.slice(0, at);
    const step = steps.find(
      one => one.name === called || one.command === called
    );
    if (at < 0 || !step) {
      throw invalid(
        `${option.split(' ')[0]} ${item}: give ${option.split(' ')[1]} with a check of this project`
      );
    }
    return [step.id, item.slice(at + 1)];
  });
}

/** @param {string[]} given - Each `<check>=<yes|no>`
 * @param {{id:string,name:string,command:string}[]} steps - Of the project
 * @returns {Record<string,boolean>} The choice, by the id of the check */
function aloneOf(given, steps) {
  const option = '--without-you <check>=<yes|no>';
  return Object.fromEntries(
    byCheck(option, given, steps).map(([id, value]) => {
      if (value !== 'yes' && value !== 'no') {
        throw invalid(`--without-you: say yes or no, not "${value}"`);
      }
      return [id, value === 'yes'];
    })
  );
}

/** Shows how the checks of a project do, and changes what may be left out.
 * @param {CommandContext} ctx - Command
 * @param {string} name - Project */
export async function checksOfProject(ctx, name) {
  const client = await ctx.client();
  const path = `/projects/${enc(name)}`;
  const { everything, leaveOut, set, withoutYou } = ctx.opts;
  if (everything && leaveOut) {
    throw invalid('Choose one of --everything and --leave-out');
  }
  const choices = await client.get(`${path}/check-steps`);
  if (everything || leaveOut || set || withoutYou) {
    const changed = await client.put(`${path}/check-steps`, {
      ...((everything || leaveOut) && {
        mode: everything ? 'everything' : 'needed',
      }),
      ...(set && {
        runs: Object.fromEntries(
          byCheck('--set <check>=<when>', set, choices.steps)
        ),
      }),
      ...(withoutYou && { alone: aloneOf(withoutYou, choices.steps) }),
    });
    ctx.out.result(changed);
    return;
  }
  const found = await client.get(`${path}/checks`);
  ctx.out.result({ ...found, choices });
  for (const { name: check, held } of choices.suggested ?? []) {
    ctx.out.info(
      `${check} passed in all ${held} changes where the reviewer would have skipped it. Answer on the dashboard, under What is checked.`
    );
  }
}
