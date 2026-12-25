import { PROVIDER_IDS } from '#config/constants.mjs';

import { choice } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatProvider, formatTime } from '../format.mjs';
import { patchSection } from '../settings.mjs';
import {
  describeFallbacks,
  fallbackPatch,
  parseFallbacks,
  parseProviderSpec,
} from '../values.mjs';
import { registerSession } from './orchestrator-session.mjs';
import { registerOrchestratorSettings } from './orchestrator-settings.mjs';
export {
  MAIN_BASE,
  showPane,
  tmuxTarget,
  runTmux,
  attachArgs,
  attach,
  registerSession,
} from './orchestrator-session.mjs';
/** @import { Command } from 'commander' */

/** @import { CommandContext, Io, Output } from '../types.d.ts' */

const LIFECYCLE = /** @type {const} */ ([
  ['start', 'start the orchestrator (when enabled)'],
  ['stop', 'stop the orchestrator'],
  ['restart', 'restart it, continuing the last session'],
]);

/**
 * Prints the orchestrator's status, its timestamps relative to now.
 *
 * @param {Output} out - The output
 * @param {any} status - `GET /orchestrator/status`
 * @returns {void}
 */
export const printOrchestratorStatus = (out, { failover, ...status }) => {
  const shown = {
    ...status,
    ...(failover && {
      failover: `in place of ${failover.from} since ${formatTime(failover.since)}: ${failover.reason}`,
    }),
  };
  out.pairs(
    Object.entries(shown)
      .filter(([key]) => key !== 'attach')
      .map(([key, value]) => [
        key,
        key === 'since' || key.endsWith('At') ? formatTime(value) : value,
      ])
  );
};

/**
 * Registers `orchestrator status` and the start, stop and restart commands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
const registerLifecycle = (io, orchestrator) => {
  const status = orchestrator
    .command('status')
    .description('state, provider and session');

  bind(io, clientOptions(status), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/orchestrator/status');

    ctx.out.result(body, data => printOrchestratorStatus(ctx.out, data));
  });

  const doctor = orchestrator
    .command('doctor')
    .description('show automatic recovery and the last status update');
  bind(io, clientOptions(doctor), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/orchestrator/doctor');
    ctx.out.result(body, data =>
      printOrchestratorStatus(ctx.out, { state: data.state, ...data.doctor })
    );
  });

  for (const [name, description] of LIFECYCLE) {
    const command = orchestrator.command(name).description(description);

    bind(io, clientOptions(command), async ctx => {
      const client = await ctx.client();
      const body = await client.post(`/orchestrator/${name}`);

      ctx.out.result(body, data => {
        ctx.out.success(`orchestrator ${name} requested`);
        printOrchestratorStatus(ctx.out, data);
      });
    });
  }
};

/**
 * Switches the orchestrator's provider, model, mode or account.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ provider: string, model: string | null }} spec - The provider and
 * model
 * @returns {Promise<void>}
 */
const useProvider = async (ctx, spec) => {
  const { mode, account } = ctx.opts;
  const client = await ctx.client();
  const entry = await patchSection(client, 'orchestrator', {
    provider: spec.provider,
    model: spec.model,
    effort: ctx.opts.effort ?? null,
    ...(mode ? { mode } : {}),
    ...(ctx.opts.accountFailover && { accountFailover: true }),
    ...(account ? { account: account === 'auto' ? null : account } : {}),
    ...fallbackPatch(ctx.opts),
  });

  ctx.out.result(entry, data => {
    const next = data.value.enabled
      ? 'run `vespiary orchestrator restart` to apply'
      : 'it is disabled: `vespiary orchestrator enable` starts it with this';

    const target = `${formatProvider(data.value)} (${data.value.mode})`;
    const saved = [target, describeFallbacks(ctx.opts)].filter(Boolean);
    ctx.out.success(`orchestrator: ${saved.join(', ')}; ${next}`);
  });
};

/**
 * Registers `orchestrator use`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} orchestrator - The `orchestrator` command
 * @returns {void}
 */
const registerUse = (io, orchestrator) => {
  const use = orchestrator
    .command('use')
    .argument(
      '<provider[:model]>',
      `${PROVIDER_IDS.join('|')}, optionally :model`,
      parseProviderSpec
    )
    .option('--effort <level>', 'reasoning effort')
    .option(
      '--mode <mode>',
      'tmux (interactive, long-lived) or headless (one turn per wake)',
      choice(['tmux', 'headless'], 'mode')
    )
    .option('--account-failover', 'allow another account of this provider')
    .option('--account <id>', 'pin an account ("auto" = pick by weight)')
    .option(
      '--fallbacks <providers>',
      'where it runs during an outage, in order: grok,codex, "none" or "auto"',
      parseFallbacks
    )
    .description(
      "switch the orchestrator's provider/model (takes effect on the next restart)"
    );

  bind(io, clientOptions(use), useProvider);
};

/**
 * Registers `vespiary orchestrator` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerOrchestratorCommands = (io, program) => {
  const orchestrator = program
    .command('orchestrator')
    .description('the orchestrator agent');

  registerLifecycle(io, orchestrator);
  registerSession(io, orchestrator);
  registerUse(io, orchestrator);
  registerOrchestratorSettings(io, orchestrator);
};
