import { MAX_CONCURRENT_JOBS, NODE_CAPABILITIES } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';
import { AGENT_NAMES } from '#providers/install-plan.mjs';
import { PERSON_ROLES } from '#services/constants.mjs';

import {
  capabilityList,
  choice,
  collect,
  examples,
  intArg,
  list,
} from '../arguments.mjs';
import { SERVICE_KINDS } from '../constants.mjs';
import { bind } from '../context.mjs';
import { parseListen } from '../init/arguments.mjs';
import { initConfigFile, initHome } from '../init/config-file.mjs';
import { inputFromFlags } from '../init/flags.mjs';
import { promptMissing } from '../init/prompts.mjs';
import { printReport } from '../init/report.mjs';
import { runInit } from '../init/run.mjs';
import { assertRootsOwn, ROOT_INIT } from '../root.mjs';
import { installedHome } from '../systemd.mjs';
import { reviewInit } from '../terms.mjs';
import { parseProviderSpec } from '../values.mjs';

/** @import { Command } from 'commander' */
/**
 * @import {
 *   CommandContext,
 *   InitInput,
 *   Io,
 *   ServiceKind,
 * } from '../types.d.ts'
 */

/**
 * Parses `--service`: `systemd` picks the system unit as root, else the user
 * unit.
 *
 * @param {string} value - The `--service` value
 * @returns {ServiceKind} The service kind
 */
const serviceArg = value => {
  if (value !== 'systemd') {
    return choice(SERVICE_KINDS, 'service')(value);
  }

  return isRoot() ? 'systemd-system' : 'systemd-user';
};

/**
 * Adds the options for the init file, the data directory and the instance.
 *
 * @param {Command} command - The init command
 * @returns {Command} The command
 */
const instanceOptions = command =>
  command
    .option(
      '--config <file>',
      'init file: bootstrap config YAML (+ seed:, + optional init: mapping)'
    )
    .option(
      '--non-interactive',
      'never prompt (also when stdin is not a terminal)'
    )
    .option(
      '--home <dir>',
      'data directory (default: $VESPIARY_HOME or ~/.local/share/vespiary)'
    )
    .option(
      '--listen <[host:]port>',
      'API address (default 127.0.0.1:7700)',
      parseListen
    )
    .option('--name <name>', 'instance name')
    .option(
      '--public-url <url>',
      'public dashboard URL (sets dashboard origin and passkey rpId)'
    )
    .option(
      '--orchestrator <provider[:model]>',
      'orchestrator agent',
      parseProviderSpec
    )
    .option('--swarm <provider[:model]>', 'worker agent', parseProviderSpec)
    .option(
      '--max-jobs <n>',
      'concurrent jobs on this node',
      intArg({ min: 0, max: MAX_CONCURRENT_JOBS })
    );

/**
 * Adds the options that seed projects, people and accounts.
 *
 * @param {Command} command - The init command
 * @returns {Command} The command
 */
const dataOptions = command =>
  command
    .option(
      '--project <name=source[@branch]>',
      'project: git URL or local path (repeatable)',
      collect
    )
    .option(
      '--person <name:role[,role]>',
      `person with roles, required: ${PERSON_ROLES.join(', ')} (repeatable)`,
      collect
    )
    .option('--owner <name>', 'shortcut for --person <name>:owner')
    .option(
      '--account <provider[:kind]=source>',
      'account; source env:VAR, file:path, @file or - (repeatable)',
      collect
    );

/**
 * Adds the options that add chat channels.
 *
 * @param {Command} command - The init command
 * @returns {Command} The command
 */
const channelOptions = command =>
  command
    .option(
      '--whatsapp',
      'add a WhatsApp channel (pair later with `vespiary messaging pair whatsapp`)'
    )
    .option(
      '--telegram-token <value>',
      'add a Telegram channel: bot token as -, @file or env:NAME'
    )
    .option(
      '--discord-token <value>',
      'add a Discord channel: bot token as -, @file or env:NAME'
    )
    .option(
      '--slack-bot-token <value>',
      'add a Slack channel: bot token (xoxb-) as -, @file or env:NAME'
    )
    .option(
      '--slack-app-token <value>',
      'Slack app-level token (xapp-, Socket Mode) as -, @file or env:NAME'
    )
    .option(
      '--group <[platform=]id>',
      'group/channel id for the new channels (repeatable)',
      collect
    );

/**
 * Adds the options for the store and the cluster.
 *
 * @param {Command} command - The init command
 * @returns {Command} The command
 */
const clusterOptions = command =>
  command
    .option(
      '--store <sqlite|postgres|postgres-url>',
      'store: sqlite, postgres (on this machine) or postgres://... (env:NAME works); a new installation is asked, else sqlite'
    )
    .option(
      '--cluster <mode>',
      'standalone|member|satellite',
      choice(['standalone', 'member', 'satellite'], 'cluster')
    )
    .option('--node-name <name>', "this node's name (default: short hostname)")
    .option('--labels <labels>', 'node labels for job placement', list)
    .option(
      '--capacity <n>',
      'node job capacity override',
      intArg({ min: 0, max: MAX_CONCURRENT_JOBS })
    )
    .option(
      '--capabilities <list>',
      `what this node does: ${NODE_CAPABILITIES.join(',')} or none (default: agents)`,
      capabilityList
    )
    .option('--code <value>', 'join token (alias for --token)')
    .option('--join <url>', 'join a primary as a satellite')
    .option('--token <value>', 'node token for --join: -, @file or env:NAME')
    .option(
      '--insecure',
      'allow --join over plain http to a non-loopback primary'
    );

/**
 * Adds the options for agent CLIs, the service and the report.
 *
 * @param {Command} command - The init command
 * @returns {Command} The command
 */
const setupOptions = command =>
  command
    .option(
      '--install-agents <agents>',
      `install agent CLIs: ${AGENT_NAMES.join(',')} (name@version pins), or none`,
      list
    )
    .option(
      '--agent-method <method>',
      'npm (default) or native installers',
      choice(['npm', 'native'], 'method')
    )
    .option(
      '--service <kind>',
      'systemd|systemd-user|systemd-system|none',
      serviceArg
    )
    .option(
      '--force',
      'overwrite existing projects, people, accounts and init-file settings with the given values'
    )
    .option('--json', 'print a JSON report');

/** @param {InitInput} input - Requested setup
 * @param {NodeJS.ProcessEnv} env - Installer environment
 */
const selectServiceHome = async (input, env) => {
  if (
    !input.home &&
    !input.file?.bootstrap.home &&
    input.service !== 'none' &&
    !input.join
  ) {
    input.home = await installedHome(
      (input.service ?? serviceArg('systemd')) === 'systemd-system'
        ? 'system'
        : 'user',
      env
    );
  }
};

/**
 * As root, refuses a data directory that is another user's, before init reads
 * or writes anything there.
 *
 * @param {InitInput} input - Requested setup
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @returns {Promise<void>}
 */
const assertRootHome = async (input, env) => {
  const home = initHome(input, env);

  await assertRootsOwn([home, initConfigFile(home, env)], {
    args: ['init', '--home', home],
    env,
    cwd: home,
    home,
  });
};

/**
 * Runs `vespiary init`: flags first, questions for the rest on a terminal.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const initHandler = async ctx => {
  const input = await inputFromFlags(ctx);
  const nonInteractive = Boolean(
    ctx.opts.nonInteractive ||
    ctx.opts.code !== undefined ||
    input.file?.init.nonInteractive ||
    !ctx.interactive ||
    ctx.opts.json
  );

  if (isRoot() && (input.service ?? 'none') !== 'none') {
    throw invalid(ROOT_INIT);
  }

  await selectServiceHome(input, ctx.io.env);

  if (isRoot()) {
    await assertRootHome(input, ctx.io.env);
  }

  if (!nonInteractive) {
    await promptMissing(ctx, input);
  }

  // The answers may name another home.
  if (isRoot()) {
    await assertRootHome(input, ctx.io.env);
  }

  input.reviews = await reviewInit(ctx, input, !nonInteractive);
  const report = await runInit(input, {
    env: ctx.io.env,
    onStep: nonInteractive ? undefined : text => ctx.prompt.info(text),
  });

  if (!nonInteractive) {
    ctx.prompt.outro('done');
  }

  ctx.out.result(report, data => printReport(ctx, data));
};

/**
 * Registers `vespiary init`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerInitCommand = (io, program) => {
  const command = program
    .command('init')
    .option(
      '--accept-terms',
      'accept the selected integration terms after review'
    )
    .description(
      'bootstrap (or re-apply) this node: config, master key, store, settings, agents, service'
    );

  for (const addOptions of [
    instanceOptions,
    dataOptions,
    channelOptions,
    clusterOptions,
    setupOptions,
  ]) {
    addOptions(command);
  }

  examples(command, [
    'vespiary init',
    'vespiary init --non-interactive --accept-terms --owner alice --swarm codex --project web=https://github.com/org/web.git@main',
    'vespiary init --config init.yaml --accept-terms',
    'vespiary init --join https://vespiary.example.com --token env:VESPIARY_JOIN_CODE',
    'vespiary init --join https://vespiary.example.com --token - --capabilities files',
  ]);
  bind(io, command, initHandler);
};
