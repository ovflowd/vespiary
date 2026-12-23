import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';

import { choice, examples } from '../arguments.mjs';
import { AGENT_USER } from '../constants.mjs';
import { bind, optionPath } from '../context.mjs';
import { applyGpuPlan, stepCommand } from '../gpu/apply.mjs';
import { detectGpuHost } from '../gpu/detect.mjs';
import { planGpuInstall } from '../gpu/plan.mjs';
import { printGpu } from '../gpu/print.mjs';
import { gpuTarget } from '../gpu/target.mjs';
import { CliExit } from '../prompts.mjs';
import { rootConfig } from '../root-config.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * The agent user and labels of this node. As root only the plain fields are
 * read, and whoever can write them does not choose whose account root changes.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<{ agentUser: string | null, labels: string[] }>} Both
 */
const gpuConfig = async ctx => {
  const { opts, io } = ctx;
  const options = {
    env: io.env,
    home: optionPath(ctx, 'home'),
    configFile: optionPath(ctx, 'config'),
  };

  if (!isRoot()) {
    const { executor, cluster } = await loadBootstrapConfig(options);

    return { agentUser: executor.agentUser, labels: cluster.labels };
  }

  const { agentUser, labels, owner, configFile } = await rootConfig(options);
  const known = [null, AGENT_USER, io.env.VESPIARY_AGENT_USER];

  if (owner && !opts.user && !known.includes(agentUser)) {
    throw invalid(
      `${configFile} is not root's and names the agent user ${agentUser}: pass --user with whose Docker gets the GPU`
    );
  }

  return { agentUser, labels };
};

/**
 * Detects the GPU and gives Docker containers access to it: runs what it may
 * and prints the rest, or prints the whole plan with `--print`.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installGpu = async ctx => {
  const { opts, io } = ctx;
  const { agentUser, labels } = await gpuConfig(ctx);
  const host = await detectGpuHost({ env: io.env });
  const target = await gpuTarget(host, {
    user: opts.user ?? agentUser,
    docker: opts.docker,
    labels,
    agentUser,
    env: io.env,
  });
  const plan = planGpuInstall(host, target);
  const root = isRoot();
  if (opts.print) {
    const context = { user: plan.user, isRoot: root };
    const commands = plan.steps.map(step => stepCommand(step, context));
    ctx.out.result({ plan, commands }, data => {
      for (const command of data.commands) {
        ctx.out.line(command);
      }
    });

    return;
  }

  const results = await applyGpuPlan(plan, { isRoot: root, env: io.env });
  ctx.out.result({ plan, results }, data => printGpu(ctx, data));
  if (results.some(result => result.status === 'failed')) {
    throw new CliExit(1);
  }
};

/**
 * Registers `vespiary install gpu`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallGpu = (io, install) => {
  const command = install
    .command('gpu')
    .option(
      '--user <name>',
      'whose Docker gets the GPU (default: executor.agentUser, else you)'
    )
    .option(
      '--docker <mode>',
      'rootful or rootless (default: detected for you, rootful for another user)',
      choice(['rootful', 'rootless'], 'mode')
    )
    .option('--print', 'only print what would run')
    .option('--home <dir>', 'data directory (default: $VESPIARY_HOME)')
    .option(
      '--config <file>',
      'bootstrap config file, when not $VESPIARY_HOME/config.yaml'
    )
    .option('--json', 'print JSON')
    .description(
      'give Docker containers the GPU (NVIDIA toolkit, AMD device access); root steps only as root, printed otherwise'
    );

  examples(command, [
    'vespiary install gpu --print',
    'sudo vespiary install gpu --user vespiary-agent --docker rootless',
  ]);
  bind(io, command, installGpu);
};
