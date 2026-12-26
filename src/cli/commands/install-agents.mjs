import { resolve } from 'node:path';

import {
  stepCommand,
  AGENT_NAMES,
  parseAgentList,
  planAgentInstall,
  userNpmPrefix,
} from '#providers/install-plan.mjs';
import { runAgentInstall } from '#providers/installers.mjs';

import { choice, examples, list } from '../arguments.mjs';
import { bind, optionPath } from '../context.mjs';
import { CliExit } from '../prompts.mjs';
import { installTerms } from '../terms.mjs';

/** @import { InstallStep } from '../types.d.ts' */
/** @import { Command } from 'commander' */
/**
 * @import { CommandContext, InstallResult, Io } from '../types.d.ts'
 */

/**
 * Prints install outcomes, warning when npm's bin directory is not on PATH.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ agents: InstallResult[], prefix: string }} result - The
 * outcomes and the npm prefix
 * @returns {void}
 */
export const printInstalls = ({ out, io }, { agents, prefix }) => {
  for (const result of agents) {
    if (result.ok) {
      out.success(`${result.agent} ${result.version} at ${result.binary}`);
      out.line(`  next: ${result.login}`);
    } else {
      out.error(`${result.agent}: ${result.error}`);
    }
  }

  const bin = resolve(prefix, 'bin');
  const onPath = (io.env.PATH ?? '').split(':').includes(bin);

  if (!onPath && agents.some(agent => agent.method === 'npm')) {
    out.warn(
      `${bin} is not on your PATH; add it (the systemd unit already includes ~/.local/bin)`
    );
  }
};

/**
 * Installs agent CLIs, or prints the plan with `--print`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string[]} names - The agents, maybe pinned
 * @returns {Promise<void>}
 */
export const installAgents = async (ctx, names) => {
  const requests = parseAgentList(names);
  let prefix = optionPath(ctx, 'prefix');

  if (!prefix) {
    prefix = await userNpmPrefix(ctx.io.env);
  }

  const steps = planAgentInstall(requests, {
    method: ctx.opts.method ?? 'npm',
    prefix,
    env: ctx.io.env,
  });

  if (ctx.opts.print) {
    ctx.out.result({ steps }, data => {
      for (const step of data.steps) {
        ctx.out.line(stepCommand(step));
      }
    });

    return;
  }

  for (const agent of requests) {
    await installTerms(ctx, agent.name);
  }
  const agents = await runAgentInstall(steps, {
    env: ctx.io.env,
    /**
     * @param {InstallStep} step - Planned agent installation
     * @returns {void}
     */
    onStep: step =>
      ctx.out.info(`installing ${step.agent} (${step.method})...`),
  });
  const installPrefix = prefix;

  ctx.out.result({ agents }, data =>
    printInstalls(ctx, { agents: data.agents, prefix: installPrefix })
  );

  if (agents.some(result => !result.ok)) {
    throw new CliExit(1);
  }
};

/**
 * Registers `vespiary install agents`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallAgents = (io, install) => {
  const command = install
    .command('agents')
    .option('--home <dir>', 'data directory of the target daemon')
    .option('--accept-terms', 'accept service terms and usage policies')
    .argument(
      '<agents>',
      `comma-separated: ${AGENT_NAMES.join(',')} (name@version to pin)`,
      list
    )
    .option(
      '--method <method>',
      'npm (default, official packages) or native (vendor install scripts)',
      choice(['npm', 'native'], 'method')
    )
    .option(
      '--prefix <dir>',
      "npm prefix (default: npm's global prefix if writable, else ~/.local)"
    )
    .option('--print', 'only print what would run')
    .option('--json', 'print JSON')
    .description('install agent CLIs for this user, without sudo');

  examples(command, [
    'vespiary install agents claude,codex',
    'vespiary install agents codex@0.177.3 --print',
  ]);
  bind(io, command, installAgents);
};
