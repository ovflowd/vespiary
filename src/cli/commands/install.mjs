import { resolve } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';
import {
  stepCommand,
  AGENT_NAMES,
  parseAgentList,
  planAgentInstall,
  runAgentInstall,
  userNpmPrefix,
} from '#providers/installers.mjs';

import { choice, examples, list } from '../arguments.mjs';
import { completionScript } from '../completion.mjs';
import { SHELLS } from '../constants.mjs';
import { bind, optionPath } from '../context.mjs';
import { installDesktop, USER_INSTALL } from '../desktop.mjs';
import { serviceConfig } from '../install-reviews.mjs';
import { CliExit } from '../prompts.mjs';
import {
  planRuntimeInstall,
  runRuntimeInstall,
  runtimeBinDir,
  runtimeNextSteps,
  runtimeStepCommand,
  RUNTIME_NAMES,
  toolBinDir,
} from '../runtime-installers.mjs';
import { installService } from '../service.mjs';
import { which } from '../system.mjs';
import { installedConfig } from '../systemd.mjs';
import { installTerms } from '../terms.mjs';
import { registerInstallGpu } from './install-gpu.mjs';
import { registerInstallRunners } from './install-runners.mjs';
import { registerInstallSystemUpdates } from './install-system-updates.mjs';
import { registerInstallTools } from './install-tools.mjs';

/** @import { Command } from 'commander' */
/** @import { RuntimeStep } from '../runtime-types.d.ts' */
/**
 * @import {
 *   CommandContext,
 *   InstallResult,
 *   Io,
 *   Output,
 *   ServiceResult,
 * } from '../types.d.ts'
 */

/**
 * Prints install outcomes, warning when npm's bin directory is not on PATH.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ agents: InstallResult[], prefix: string }} result - The
 * outcomes and the npm prefix
 * @returns {void}
 */
const printInstalls = ({ out, io }, { agents, prefix }) => {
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
const installAgents = async (ctx, names) => {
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
    /** @param {import("../types.d.ts").InstallStep} step - Planned agent installation */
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
const registerInstallAgents = (io, install) => {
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

/**
 * A progress callback announcing each runtime step.
 *
 * @param {Output} out - The output
 * @returns {(step: RuntimeStep) => void} The callback
 */
const announceRuntimeStep = out => step =>
  out.info(`${step.kind}: ${runtimeStepCommand(step)}`);

/**
 * Installs a local model runtime and pulls a model, or prints the plan.
 *
 * @param {CommandContext} ctx - The command context
 * @param {'ollama' | 'mlx'} runtime - The runtime
 * @returns {Promise<void>}
 */
const installRuntime = async (ctx, runtime) => {
  const model = ctx.opts.model ?? null;
  const host = {
    platform: process.platform,
    arch: process.arch,
    env: ctx.io.env,
    which,
    binDir: toolBinDir,
  };
  const steps = await planRuntimeInstall(
    { runtime, model, skipInstall: !ctx.opts.install },
    host
  );
  const binDir = await runtimeBinDir(runtime, host);
  const next = runtimeNextSteps(runtime, model, binDir);

  if (ctx.opts.print) {
    ctx.out.result({ steps, next }, data => {
      for (const step of data.steps) {
        ctx.out.line(runtimeStepCommand(step));
      }
    });

    return;
  }

  await installTerms(ctx, runtime);
  const results = await runRuntimeInstall(steps, {
    env: ctx.io.env,
    onStep: announceRuntimeStep(ctx.out),
  });
  const failed = results.find(result => !result.ok);

  ctx.out.result({ runtime, results, next }, data => {
    for (const result of data.results) {
      if (result.ok) {
        ctx.out.success(runtimeStepCommand(result.step));
      } else {
        ctx.out.error(`${runtimeStepCommand(result.step)}: ${result.error}`);
      }
    }

    if (!failed) {
      for (const line of data.next) {
        ctx.out.line(`  next: ${line}`);
      }
    }
  });

  if (failed) {
    throw new CliExit(1);
  }
};

/**
 * Registers `vespiary install runtime`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
const registerInstallRuntime = (io, install) => {
  const command = install
    .command('runtime')
    .option('--home <dir>', 'data directory of the target daemon')
    .option('--accept-terms', 'accept service terms and usage policies')
    .argument(
      '<runtime>',
      RUNTIME_NAMES.join('|'),
      choice([...RUNTIME_NAMES], 'runtime')
    )
    .option('--model <name>', 'pull this model after installing')
    .option('--no-install', 'only pull the model; the runtime is installed')
    .option('--print', 'only print what would run')
    .option('--json', 'print JSON')
    .description(
      'install a local model runtime (Ollama, or MLX on Apple silicon) and pull a model'
    );

  examples(command, [
    'vespiary install runtime ollama --model qwen3-coder:30b',
    'vespiary install runtime mlx --model mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit',
    'vespiary install runtime ollama --no-install --model gpt-oss:20b',
  ]);
  bind(io, command, installRuntime);
};

/**
 * Prints where the unit went and what is left to do.
 *
 * @param {CommandContext} ctx - The command context
 * @param {ServiceResult} result - The installed unit
 * @returns {void}
 */
const printService = ({ out, io, opts }, result) => {
  if (result.file === 'printed') {
    io.stdout.write(
      opts.print === 'socket' ? (result.socket?.unit ?? '') : result.unit
    );
  } else {
    if (result.socket) {
      out.success(`${result.socket.path} ${result.socket.file}`);
    }

    out.success(`${result.path} ${result.file}`);

    if (result.systemctl?.ok) {
      out.success(result.systemctl.steps.join(' && '));
    }
  }

  // On stderr, since a printed unit often goes from stdout into its file.
  for (const hint of result.hints) {
    out.warn(hint);
  }
};

/**
 * Refuses a login service as root before its config is looked for, which is
 * the user's.
 *
 * @param {Record<string, any>} opts - The command's options
 * @returns {void}
 */
const assertLoginUser = ({ launchd, windows, print }) => {
  if ((launchd || windows) && !print && isRoot()) {
    throw invalid(USER_INSTALL);
  }
};

/**
 * Installs the daemon's systemd unit.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installUnit = async ctx => {
  const { opts } = ctx;

  if (opts.systemdUser && opts.systemdSystem) {
    throw invalid('choose --systemd-user or --systemd-system');
  }

  if (![undefined, true, 'service', 'socket'].includes(opts.print)) {
    throw invalid('--print takes service or socket');
  }

  assertLoginUser(opts);

  const system = opts.systemdSystem || (!opts.systemdUser && isRoot());
  if (opts.launchd || opts.windows) {
    const desktop = await serviceConfig(ctx, system);
    await installDesktop(ctx, desktop.home);
    return;
  }
  const { env } = ctx.io;
  const home = optionPath(ctx, 'home') ?? env.VESPIARY_HOME;
  const installed = await installedConfig(
    system ? 'system' : 'user',
    env,
    home
  );
  const file = opts.config ?? installed;
  const target = { ...ctx, opts: { ...opts, config: file } };
  const config = await serviceConfig(target, system);
  const result = await installService({
    settingsSeed: config.seed.settings,
    scope: system ? 'system' : 'user',
    print: Boolean(opts.print),
    start: opts.start,
    user: opts.user,
    home: config.home,
    listen: config.listen,
    configFile: file ? config.configFile : null,
    env,
  });

  if (opts.print === 'socket' && !result.socket) {
    throw invalid(
      `listen.host ${config.listen.host} is not an IP address (or listen.port is 0): systemd cannot hold it, so there is no socket unit`
    );
  }

  ctx.out.result(result, data => printService(ctx, data));
};

/**
 * Registers `vespiary install service`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
const registerInstallService = (io, install) => {
  const command = install
    .command('service')
    .option('--launchd', 'macOS login LaunchAgent')
    .option('--windows', 'Windows logon task')
    .option('--systemd-user', 'user unit (default unless root)')
    .option('--systemd-system', 'a system unit (needs root)')
    .option(
      '--user <name>',
      "system unit account (default: the current user; as root the installed unit's, else the owner of --home)"
    )
    .option(
      '--print [unit]',
      'print a unit instead of installing: service (default) or socket'
    )
    .option('--no-start', 'enable without starting')
    .option(
      '--home <dir>',
      'data directory the service uses (default: $VESPIARY_HOME)'
    )
    .option(
      '--config <file>',
      "bootstrap config file, when not $VESPIARY_HOME/config.yaml (default: the installed unit's)"
    )
    .option('--json', 'print JSON')
    .description('install a systemd unit, LaunchAgent or Windows logon task');

  bind(io, command, installUnit);
};

/**
 * Registers `vespiary install` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerInstallCommands = (io, program) => {
  const install = program
    .command('install')
    .description(
      'install agent CLIs, a local model runtime, gh and glab, a systemd service, GPU access, remote runners, the system update helper or shell completion'
    );

  registerInstallAgents(io, install);
  registerInstallRuntime(io, install);
  registerInstallTools(io, install);
  registerInstallService(io, install);
  registerInstallGpu(io, install);
  registerInstallRunners(io, install);
  registerInstallSystemUpdates(io, install);

  const completion = install
    .command('completion')
    .argument('<shell>', SHELLS.join('|'), choice(SHELLS, 'shell'))
    .description('print a shell completion script');

  bind(io, completion, async (ctx, shell) => {
    ctx.io.stdout.write(completionScript(program, shell));
  });
};
