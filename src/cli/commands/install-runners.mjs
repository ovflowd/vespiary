import { forbidden, unavailable } from '#core/errors.mjs';
import { runnerHostChecks } from '#runners/doctor.mjs';
import { planRunnerInstall, runRunnerInstall } from '#runners/install.mjs';

import { examples, intArg } from '../arguments.mjs';
import { bind } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { InstallStep as RunnerInstallStep } from '#runners/types.d.ts' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * One install step as a line a human can read or run.
 *
 * @param {RunnerInstallStep} step - The step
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
    daemonPort: opts.daemonPort,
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
   * @param {RunnerInstallStep} step - The step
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
export const registerInstallRunners = (io, install) => {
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
    .option(
      '--daemon-port <port>',
      "the daemon's API port, which no session may bind (default 7700)",
      intArg({ min: 1024, max: 65_535 })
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
