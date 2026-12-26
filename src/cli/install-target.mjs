import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { isRoot } from '#core/owners.mjs';
import { readTarget } from '#services/installation-reviews.mjs';

import { createClient } from './client.mjs';
import { ROOT_REQUEST_TIMEOUT_MS } from './constants.mjs';
import { optionPath } from './context.mjs';
import { assertPort, rootConfig } from './root-config.mjs';
import { installedHome } from './systemd.mjs';

/** @import { PlainConfig } from '#config/types.d.ts' */
/** @import { Client, CommandContext } from './types.d.ts' */

/** Root reads plain fields only. The daemon defers changed terms as it starts,
 * so root leaves its store alone.
 * @param {CommandContext} ctx - Service installer
 * @param {boolean} system - System unit
 * @returns {Promise<Pick<PlainConfig,'home'|'configFile'|'listen'|'seed'>>} What the units need
 */
export const serviceConfig = async (ctx, system) => {
  const { opts, io } = ctx;
  let home = optionPath(ctx, 'home');
  const configFile = optionPath(ctx, 'config');
  if (isRoot()) {
    const { user } = opts;
    const plain = await rootConfig({ home, configFile, user, env: io.env });
    await assertPort(plain, io.env);
    return plain;
  }
  if (!home && !opts.config && !opts.launchd && !opts.windows) {
    home = await installedHome(system ? 'system' : 'user', io.env);
  }
  const config = await loadBootstrapConfig({ env: io.env, home, configFile });
  if (!opts.print) {
    await readTarget(config.store, [], io.env);
  }
  return config;
};

/** The daemon root names. Its answers are data, and may never come.
 * @param {CommandContext} ctx - Installer
 * @returns {Promise<Client>} A client connected to the resolved root daemon.
 */
export const rootTarget = async ctx => {
  const { opts, io } = ctx;
  const { env } = io;
  const home = optionPath(ctx, 'home');
  if (opts.url || (!opts.socket && !home && env.VESPIARY_URL)) {
    return ctx.client();
  }
  let socket =
    optionPath(ctx, 'socket') ?? (home ? undefined : env.VESPIARY_SOCKET);
  if (!socket) {
    const plain = await rootConfig({
      home,
      env: { ...env, VESPIARY_SOCKET: undefined },
    });
    ({ socket } = plain);
  }
  return createClient({
    kind: 'socket',
    socket,
    timeoutMs: ROOT_REQUEST_TIMEOUT_MS,
  });
};

/** Resolve an explicit target before falling back to the installed unit.
 * @param {CommandContext} ctx - Installer or updater
 * @returns {Promise<{client:Client,home?:string}>} Daemon, and the home whose store may be read
 */
export const installationTarget = async ctx => {
  const { env } = ctx.io;
  if (isRoot()) {
    const client = await rootTarget(ctx);
    return { client };
  }
  if (ctx.opts.socket || ctx.opts.url) {
    const client = await ctx.client();
    return { client };
  }
  let home = optionPath(ctx, 'home');
  if (!home && !env.VESPIARY_SOCKET && !env.VESPIARY_URL) {
    home = await installedHome('user', env);
  }
  let client;
  if (home) {
    const config = await loadBootstrapConfig({
      home,
      env: { ...env, VESPIARY_SOCKET: undefined },
    });
    client = createClient({ kind: 'socket', socket: config.socket });
  } else {
    client = await ctx.client();
  }
  return { client, home };
};
