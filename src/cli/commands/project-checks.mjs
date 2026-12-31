/** `vespiary projects checks`: how the checks of a project do, and what may be
 * left out of them. */

import { invalid } from '#core/errors.mjs';

import { enc } from '../arguments.mjs';

/** @import { CommandContext } from '../types.d.ts' */

/** @param {string[]} given - Each `<check>=<when>`
 * @param {{id:string,name:string,command:string}[]} steps - Of the project
 * @returns {Record<string,string>} When to run, by the id of the check */
function runsOf(given, steps) {
  return Object.fromEntries(
    given.map(item => {
      const at = item.lastIndexOf('=');
      const called = item.slice(0, at);
      const step = steps.find(
        one => one.name === called || one.command === called
      );
      if (at < 0 || !step) {
        throw invalid(
          `--set ${item}: give <check>=<when> with a check of this project`
        );
      }
      return [step.id, item.slice(at + 1)];
    })
  );
}

/** Shows how the checks of a project do, and changes what may be left out.
 * @param {CommandContext} ctx - Command
 * @param {string} name - Project */
export async function checksOfProject(ctx, name) {
  const client = await ctx.client();
  const path = `/projects/${enc(name)}`;
  const { everything, leaveOut, set } = ctx.opts;
  if (everything && leaveOut) {
    throw invalid('Choose one of --everything and --leave-out');
  }
  const choices = await client.get(`${path}/check-steps`);
  if (everything || leaveOut || set) {
    const changed = await client.put(`${path}/check-steps`, {
      ...((everything || leaveOut) && {
        mode: everything ? 'everything' : 'needed',
      }),
      ...(set && { runs: runsOf(set, choices.steps) }),
    });
    ctx.out.result(changed);
    return;
  }
  const found = await client.get(`${path}/checks`);
  ctx.out.result({ ...found, choices });
}
