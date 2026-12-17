import { resolve } from 'node:path';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { forbidden, invalid, unavailable } from '#core/errors.mjs';
import { runnerHostChecks } from '#runners/doctor.mjs';
import { planRunnerInstall, runRunnerInstall } from '#runners/install.mjs';

import { choice, examples, intArg, list } from '../arguments.mjs';
import { completionScript } from '../completion.mjs';
import { SHELLS } from '../constants.mjs';
import { bind, optionPath } from '../context.mjs';
import { applyGpuPlan, stepCommand as gpuStepCommand } from '../gpu/apply.mjs';
import { detectGpuHost } from '../gpu/detect.mjs';
import { planGpuInstall } from '../gpu/plan.mjs';
import { printGpu } from '../gpu/print.mjs';
import { gpuTarget } from '../gpu/target.mjs';
import {
  AGENT_NAMES,
  parseAgentList,
  planAgentInstall,
  runAgentInstall,
  userNpmPrefix,
} from '../installers.mjs';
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

/** @import { Command } from 'commander' */
/** @import { RuntimeStep } from '../runtime-types.d.ts' */
/**
 * @import {
 *   CommandContext,
 *   InstallResult,
 *   InstallStep,
 *   Io,
 *   Output,
 *   ServiceResult,
 * } from '../types.d.ts'
 */

/**
 * The shell command a planned install step runs.
 *
 * @param {InstallStep} step - The step
 * @returns {string} The command line
 */
const stepCommand = step =>
  step.script
    ? `curl -fsSL ${step.script} -o install.sh && bash install.sh ${step.args.join(' ')}`.trim()
    : [step.command, ...step.args].join(' ');

/**
 * A progress callback announcing each install step.
 *
 * @param {Output} out - The output
 * @returns {(step: InstallStep) => void} The callback
 */
const announceStep = out => step =>
  out.info(`installing ${step.agent} (${step.method})...`);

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

  const agents = await runAgentInstall(steps, {
    env: ctx.io.env,
    onStep: announceStep(ctx.out),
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
 * Detects the GPU and gives Docker containers access to it: runs what it may
 * and prints the rest, or prints the whole plan with `--print`.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installGpu = async ctx => {
  const { opts, io } = ctx;
  const config = await loadBootstrapConfig({
    env: io.env,
    home: optionPath(ctx, 'home'),
    configFile: optionPath(ctx, 'config'),
  });
  const host = await detectGpuHost({ env: io.env });
  const target = await gpuTarget(host, {
    user: opts.user ?? config.executor.agentUser,
    docker: opts.docker,
    labels: config.cluster.labels,
    agentUser: config.executor.agentUser,
    env: io.env,
  });
  const plan = planGpuInstall(host, target);
  const isRoot = process.getuid?.() === 0;
  if (opts.print) {
    const context = { user: plan.user, isRoot };
    const commands = plan.steps.map(step => gpuStepCommand(step, context));
    ctx.out.result({ plan, commands }, data => {
      for (const command of data.commands) {
        ctx.out.line(command);
      }
    });

    return;
  }

  const results = await applyGpuPlan(plan, { isRoot, env: io.env });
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
const registerInstallGpu = (io, install) => {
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

    return;
  }

  if (result.socket) {
    out.success(`${result.socket.path} ${result.socket.file}`);
  }

  out.success(`${result.path} ${result.file}`);

  if (result.systemctl?.ok) {
    out.success(result.systemctl.steps.join(' && '));
  }

  for (const hint of result.hints) {
    out.warn(hint);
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

  const system =
    opts.systemdSystem || (!opts.systemdUser && process.getuid?.() === 0);
  const config = await loadBootstrapConfig({
    env: ctx.io.env,
    home: optionPath(ctx, 'home'),
    configFile: optionPath(ctx, 'config'),
  });
  const result = await installService({
    scope: system ? 'system' : 'user',
    print: Boolean(opts.print),
    start: opts.start,
    user: opts.user,
    home: config.home,
    listen: config.listen,
    configFile: opts.config ? config.configFile : null,
    env: ctx.io.env,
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
    .option(
      '--systemd-user',
      'a user unit (default unless root; no root needed)'
    )
    .option('--systemd-system', 'a system unit (needs root)')
    .option(
      '--user <name>',
      'system unit: account to run as (default: the current user)'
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
      'bootstrap config file, when not $VESPIARY_HOME/config.yaml'
    )
    .option('--json', 'print JSON')
    .description('install the systemd units for the daemon');

  bind(io, command, installUnit);
};

/**
 * One install step as a line a human can read or run.
 *
 * @param {import('#runners/types.d.ts').InstallStep} step - The step
 * @returns {string} The line
 */
const runnerStepLine = step => {
  switch (step.kind) {
    case 'run':
      return `${step.argv.join(' ')}    # ${step.why}`;
    case 'dir':
      return `install -d -o ${step.owner} -g ${step.group} -m ${step.mode.toString(8)} ${step.path}`;
    case 'line':
      return `grep -qxF ${step.line} ${step.path} || echo ${step.line} >> ${step.path}`;
    default:
      return `write ${step.path} (mode ${step.mode.toString(8)})`;
  }
};

/**
 * Creates the slot users, units, polkit rule, hook and manifest for remote
 * runners, as root; `--print` only shows the plan.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installRunners = async ctx => {
  const { opts } = ctx;
  const plan = planRunnerInstall({
    instances: opts.instances,
    root: opts.root,
    vespiaryHome: opts.vespiaryHome,
    vespiaryUser: opts.user,
    healthPort: opts.healthPort,
    memoryMax: opts.memory,
    cpuQuota: opts.cpu,
    binary: opts.binary,
  });

  if (opts.print) {
    ctx.out.result(plan, data => {
      for (const step of data.steps) {
        ctx.out.line(runnerStepLine(step));
      }
    });

    return;
  }

  if (process.getuid?.() !== 0) {
    throw forbidden(
      'installing runners creates users and units: run it as root, or pass --print to see the plan'
    );
  }

  const host = await runnerHostChecks();
  const missing = host.filter(item => !item.ok);

  // On an older host the units install fine and then never start.
  if (missing.length > 0) {
    throw unavailable(
      `this host cannot run the runner units: ${missing.map(item => item.detail).join('; ')}`
    );
  }

  /**
   * Says what each command of the install is for.
   *
   * @param {import('#runners/types.d.ts').InstallStep} step - The step
   * @returns {void}
   */
  const announce = step => {
    if (step.kind === 'run') {
      ctx.out.info(step.why);
    }
  };

  await runRunnerInstall(plan.steps, { env: ctx.io.env, onStep: announce });
  ctx.out.result({ manifest: plan.manifest }, data => {
    ctx.out.success(
      `${data.manifest.slots.length} runner slot(s) under ${data.manifest.root}`
    );
    ctx.out.line(
      '  next: vespiary runners add claude --node <id> --instances <n> --secret @file'
    );
  });
};

/**
 * Registers `vespiary install runners`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
const registerInstallRunners = (io, install) => {
  const command = install
    .command('runners')
    .requiredOption(
      '--instances <n>',
      'slots: one user, unit and session each',
      intArg({ min: 1, max: 64 })
    )
    .option(
      '--binary <path>',
      'the claude binary the units run (default /usr/local/bin/claude)'
    )
    .option('--root <dir>', 'runner files (default /var/lib/vespiary-runners)')
    .option(
      '--vespiary-home <dir>',
      "the daemon's data directory (default /var/lib/vespiary)"
    )
    .option('--user <name>', "the daemon's user (default vespiary)")
    .option(
      '--health-port <port>',
      'orchestrator health port; slot n uses this plus n (default 18080)',
      intArg({ min: 1024, max: 65_000 })
    )
    .option('--memory <size>', 'memory per slot (default 4G)')
    .option('--cpu <percent>', 'CPU per slot (default 200%)')
    .option('--print', 'only print what would run')
    .option('--json', 'print JSON')
    .description(
      'create runner slot users, units and the polkit rule (root; docs/runners.md)'
    );

  examples(command, [
    'sudo vespiary install runners --instances 4 --binary /usr/local/bin/claude',
    'vespiary install runners --instances 2 --print',
  ]);
  bind(io, command, installRunners);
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
      'install agent CLIs, a local model runtime, a systemd service, GPU access, remote runners or shell completion'
    );

  registerInstallAgents(io, install);
  registerInstallRuntime(io, install);
  registerInstallService(io, install);
  registerInstallGpu(io, install);
  registerInstallRunners(io, install);

  const completion = install
    .command('completion')
    .argument('<shell>', SHELLS.join('|'), choice(SHELLS, 'shell'))
    .description('print a shell completion script');

  bind(io, completion, async (ctx, shell) => {
    ctx.io.stdout.write(completionScript(program, shell));
  });
};
