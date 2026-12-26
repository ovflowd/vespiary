import { forbidden, invalid, unavailable } from '#core/errors.mjs';
import { planRunnerInstall } from '#runners/claude/install.mjs';
import { planCodexInstall } from '#runners/codex/install.mjs';
import { bindRulesCheck, runnerHostChecks } from '#runners/doctor.mjs';
import { planGithubInstall } from '#runners/github/install.mjs';
import { readManifest } from '#runners/manifest.mjs';
import { runRunnerInstall } from '#runners/run-install.mjs';

import { choice, examples, intArg } from '../arguments.mjs';
import { bind } from '../context.mjs';
import { installTerms } from '../terms.mjs';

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

/** The root-owned record of what is installed. */
const MANIFEST = '/etc/vespiary/runners.json';

/**
 * The install plan for the kind asked for: Codex's instances
 * (experimental, with a manifest of their own), or Claude's or GitHub's
 * slots on top of what is installed: a GitHub install keeps the Claude
 * slots, and the other way round.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<any>} The plan
 */
const planFor = async ctx => {
  const { opts } = ctx;

  if (opts.kind === 'codex') {
    return planCodexInstall({
      instances: opts.instances,
      root: opts.root,
      vespiaryHome: opts.home ?? opts.vespiaryHome,
      vespiaryUser: opts.user,
      daemonPort: opts.daemonPort,
      memoryMax: opts.memory,
      cpuQuota: opts.cpu,
      binary: opts.binary,
    });
  }

  const existing = await readManifest(MANIFEST);

  if (opts.kind === 'github') {
    return planGithubInstall(
      {
        maxSlots: opts.maxSlots ?? opts.instances,
        root: opts.root,
        vespiaryHome: opts.home ?? opts.vespiaryHome,
        vespiaryUser: opts.user,
        daemonPort: opts.daemonPort,
        docker: opts.docker,
        arch: opts.arch,
        memoryMax: opts.memory,
        cpuQuota: opts.cpu,
      },
      existing
    );
  }

  if (opts.instances === undefined) {
    throw invalid('pass --instances: the number of Claude runner slots');
  }

  return planRunnerInstall(
    {
      instances: opts.instances,
      root: opts.root,
      vespiaryHome: opts.home ?? opts.vespiaryHome,
      vespiaryUser: opts.user,
      healthPort: opts.healthPort,
      daemonPort: opts.daemonPort,
      memoryMax: opts.memory,
      cpuQuota: opts.cpu,
      binary: opts.binary,
    },
    existing
  );
};

/**
 * What to do after an install.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} manifest - What was installed
 * @returns {void}
 */
const printNext = (ctx, manifest) => {
  if (manifest.kind === 'codex') {
    ctx.out.success(
      `${manifest.instances.length} Codex instance(s) under ${manifest.root} (experimental)`
    );
    ctx.out.line(
      '  next: vespiary config set runners.codex.enabled true, then vespiary runners add codex --node <id> --instances <n>'
    );

    return;
  }

  const github = manifest.github?.slots.length ?? 0;

  ctx.out.success(
    `${manifest.slots.length} Claude and ${github} GitHub runner slot(s) under ${manifest.root}`
  );
  ctx.out.line(
    ctx.opts.kind === 'github'
      ? '  next: vespiary runners add github --node <id> --scope org:<org> --count <n> --app-id <id> --app-key @key.pem'
      : '  next: vespiary runners add claude --node <id> --instances <n> --secret @file'
  );
};

/**
 * Says when this host leaves out the port rules of the units.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const warnOfBindRules = async ctx => {
  const rules = await bindRulesCheck();

  if (rules.status === 'warn') {
    ctx.out.warn(rules.detail);
  }
};

/**
 * Creates the slot users, units, polkit rule, scripts and manifest for remote
 * runners, as root; `--print` only shows the plan.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installRunners = async ctx => {
  const { opts } = ctx;
  const plan = await planFor(ctx);

  if (opts.print) {
    ctx.out.result(plan, data => {
      for (const step of data.steps) {
        ctx.out.line(runnerStepLine(step));
      }
    });

    // The plan may be for another machine, but only Linux runs it.
    if (process.platform === 'linux') {
      await warnOfBindRules(ctx);
    }

    return;
  }

  if (process.getuid?.() !== 0) {
    throw forbidden(
      'installing runners creates users and units: run it as root, or pass --print to see the plan'
    );
  }

  await installTerms(
    { ...ctx, opts: { ...opts, home: plan.manifest.vespiaryHome } },
    opts.kind === 'github' ? 'github-actions' : opts.kind
  );
  const host = await runnerHostChecks();
  const missing = host.filter(item => !item.ok);

  // On an older host the units install fine and then never start.
  if (missing.length > 0) {
    throw unavailable(
      `this host cannot run the runner units: ${missing.map(item => item.detail).join('; ')}`
    );
  }

  await warnOfBindRules(ctx);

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
  ctx.out.result({ manifest: plan.manifest }, data =>
    printNext(ctx, data.manifest)
  );
};

/**
 * The options only a GitHub Actions install reads.
 *
 * @param {Command} command - The command
 * @returns {Command} The command
 */
const githubInstallFlags = command =>
  command
    .option(
      '--max-slots <n>',
      'GitHub slots: one user, unit and job each',
      intArg({ min: 1, max: 64 })
    )
    .option(
      '--docker <mode>',
      'GitHub: none (default) or rootless Docker per slot',
      choice(['none', 'rootless'], 'Docker mode')
    )
    .option(
      '--arch <arch>',
      'GitHub: x64 or arm64 (default: this machine)',
      choice(['x64', 'arm64'], 'architecture')
    );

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
    .option('--home <dir>', 'data directory of the target daemon')
    .option('--accept-terms', 'accept service terms and usage policies')
    .option(
      '--instances <n>',
      'slots: one user, unit and session each (codex: one login each)',
      intArg({ min: 1, max: 64 })
    )
    .option(
      '--kind <kind>',
      'claude, github, or codex (experimental remote control)',
      choice(['claude', 'github', 'codex'], 'kind'),
      'claude'
    )
    .option(
      '--binary <path>',
      'the binary the units run (default /usr/local/bin/claude or codex)'
    )
    .option(
      '--root <dir>',
      'runner files (default /var/lib/vespiary-runners, codex /var/lib/vespiary-codex)'
    )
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

  githubInstallFlags(command);
  examples(command, [
    'sudo vespiary install runners --instances 4 --binary /usr/local/bin/claude',
    'vespiary install runners --instances 2 --print',
    'sudo vespiary install runners --kind codex --instances 1 --binary /usr/local/bin/codex',
    'sudo vespiary install runners --kind github --max-slots 2 --docker rootless',
  ]);
  bind(io, command, installRunners);
};
