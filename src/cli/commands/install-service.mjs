import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';

import { bind, optionPath } from '../context.mjs';
import { installDesktop, USER_INSTALL } from '../desktop.mjs';
import { serviceConfig } from '../install-reviews.mjs';
import { installService } from '../service.mjs';
import { installedConfig } from '../systemd.mjs';
/** @import { Command } from 'commander' */
/**
 * @import { CommandContext, Io, ServiceResult } from '../types.d.ts'
 */

/**
 * Prints where the unit went and what is left to do.
 *
 * @param {CommandContext} ctx - The command context
 * @param {ServiceResult} result - The installed unit
 * @returns {void}
 */
export const printService = ({ out, io, opts }, result) => {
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
export const assertLoginUser = ({ launchd, windows, print }) => {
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
export const installUnit = async ctx => {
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
export const registerInstallService = (io, install) => {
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
