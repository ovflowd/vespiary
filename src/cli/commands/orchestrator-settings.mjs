import { bind, clientOptions } from '../context.mjs';
import { readValueArg } from '../input.mjs';
import { patchSection } from '../settings.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

const TOGGLES = /** @type {const} */ ([
  ['enable', true],
  ['disable', false],
]);

/**
 * Shows, sets or clears the owner's text appended to the orchestrator's
 * instructions.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string | undefined} textArg - The new text, if any
 * @returns {Promise<void>}
 */
const promptAppend = async (ctx, textArg) => {
  const client = await ctx.client();

  let text = '';

  if (!ctx.opts.clear) {
    if (textArg === undefined) {
      const entry = await client.get('/settings/orchestrator');

      ctx.out.result({ promptAppend: entry.value.promptAppend }, data =>
        ctx.out.line(data.promptAppend || '(empty)')
      );

      return;
    }

    text = await readValueArg(ctx.io, textArg);
  }

  const entry = await patchSection(client, 'orchestrator', {
    promptAppend: text,
  });

  ctx.out.result(entry, () =>
    ctx.out.success(
      ctx.opts.clear ? 'prompt addition cleared' : 'prompt addition saved'
    )
  );
};

/**
 * Registers `orchestrator enable`, `disable` and `prompt`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
export const registerOrchestratorSettings = (io, orchestrator) => {
  for (const [name, enabled] of TOGGLES) {
    const command = orchestrator
      .command(name)
      .description(`${name} the orchestrator`);

    bind(io, clientOptions(command), async ctx => {
      const client = await ctx.client();
      const entry = await patchSection(client, 'orchestrator', { enabled });

      ctx.out.result(entry, () => ctx.out.success(`orchestrator ${name}d`));
    });
  }

  const prompt = orchestrator
    .command('prompt')
    .argument(
      '[text]',
      'owner instructions appended to the built-in prompt; - stdin, @file'
    )
    .option('--clear', 'remove the appended text')
    .description(
      "show or set the text appended to the orchestrator's instructions"
    );

  bind(io, clientOptions(prompt), promptAppend);
};
