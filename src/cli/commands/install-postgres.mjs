import { userInfo } from 'node:os';

import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';
import { shellJoin } from '#core/shell.mjs';

import { examples } from '../arguments.mjs';
import { AGENT_USER } from '../constants.mjs';
import { bind } from '../context.mjs';
import { linuxFamily, localStoreUrl } from '../local-postgres.mjs';
import {
  assertLogin,
  assertUsable,
  databaseSteps,
  inspectServer,
  readDatabase,
  runStep,
  serverSteps,
} from '../postgres-setup.mjs';
import { lookupAccount } from '../service-account.mjs';
import { installedUnit } from '../systemd.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */
/** @import { SetupStep } from '../postgres-types.d.ts' */

/** A system user's name, which also serves as a role's name. */
const USER_NAME = /^[a-z_][a-z0-9_-]*$/;

/** Accounts that must have no role of Vespiary. */
const NOT_FOR_VESPIARY = new Set(['root', 'postgres', AGENT_USER]);

/**
 * The user the daemon runs as: the one named, the installed system service's,
 * or whoever called sudo.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<string>} The user
 */
const daemonUser = async ({ opts, io }) => {
  let { user } = opts;

  if (!user) {
    const unit = await installedUnit('system', io.env);
    user = unit?.user ?? io.env.SUDO_USER ?? userInfo().username;
  }

  if (NOT_FOR_VESPIARY.has(user) || !USER_NAME.test(user)) {
    throw invalid(
      `${JSON.stringify(user)} cannot have Vespiary's database: name the user the daemon runs as with --user`
    );
  }

  const account = await lookupAccount(user, io.env);

  if (!account) {
    throw invalid(`no local user ${user}`);
  }

  return user;
};

/**
 * The steps as a person would type them.
 *
 * @param {SetupStep[]} steps - The steps
 * @returns {string[]} The command lines
 */
const lines = steps => steps.map(({ argv }) => shellJoin(argv));

/**
 * Sets up PostgreSQL on this machine for one user: each step is shown before
 * any runs, and a server that was there already is left as it is.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installPostgres = async ctx => {
  const { opts, io, out } = ctx;
  const family = await linuxFamily();

  if (!family) {
    throw invalid(
      'Vespiary sets PostgreSQL up on Debian, Ubuntu and Arch only: keep SQLite, or set a server up yourself and give its URL to vespiary init --store (docs/deployment/bare-metal.md#database)'
    );
  }

  const root = isRoot();

  if (!root && !opts.print) {
    throw invalid(
      'this needs root: run it with sudo, or see its steps with --print'
    );
  }

  const user = await daemonUser(ctx);
  /**
   * Runs one command of the setup as this caller's environment has it.
   *
   * @param {string[]} argv - Program and arguments
   * @returns {Promise<string>} What it printed
   */
  const run = argv => runStep(argv, io.env);
  const server = await inspectServer(family, { root, env: io.env });
  const setup = serverSteps(server);
  const existing = setup.length === 0;
  let found;

  if (existing && root) {
    found = await readDatabase(user, run);
    assertUsable(found, user);
  }

  const planned = lines([...setup, ...databaseSteps(user, found)]);
  const url = localStoreUrl(user);

  if (opts.print) {
    out.result({ user, url, steps: planned }, () => {
      for (const line of planned) {
        io.stdout.write(`${line}\n`);
      }
    });

    return;
  }

  // On stderr, so that --json keeps stdout for the result.
  io.stderr.write(
    `${existing ? 'PostgreSQL is here already: its settings are not touched.' : 'PostgreSQL is not set up here yet.'} As root, for the user ${user}:\n${planned.map(line => `  ${line}\n`).join('')}`
  );
  await ctx.confirm(`Run these ${planned.length} steps?`);

  for (const { argv } of setup) {
    io.stderr.write(`+ ${shellJoin(argv)}\n`);
    await run(argv);
  }

  if (!found) {
    found = await readDatabase(user, run);
    assertUsable(found, user);
  }

  for (const { argv } of databaseSteps(user, found)) {
    io.stderr.write(`+ ${shellJoin(argv)}\n`);
    await run(argv);
  }

  await assertLogin(user, run);
  out.result({ user, url, steps: planned }, () => {
    out.success(`PostgreSQL is ready for ${user}`);
    io.stdout.write(
      `As ${user}, a new installation takes it with: vespiary init (or vespiary init --store postgres)\n`
    );
  });
};

/**
 * Registers `vespiary install postgres`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallPostgres = (io, install) => {
  const command = install
    .command('postgres')
    .option(
      '--user <name>',
      "the daemon's user (default: the installed system unit's, else whoever called sudo)"
    )
    .option('--print', 'show the steps and run none')
    .option('-y, --yes', 'do not ask for confirmation')
    .option('--json', 'print JSON')
    .description(
      'set up PostgreSQL on this machine for a new installation (Debian, Ubuntu, Arch; needs root)'
    );

  examples(command, [
    'vespiary install postgres --print',
    'sudo vespiary install postgres --user vespiary',
  ]);
  bind(io, command, installPostgres);
};
