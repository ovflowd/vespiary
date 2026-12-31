import { clearListenEnv, takeListenFds } from '#core/activation.mjs';
import { endCommands, leadGroups } from '#core/process-group.mjs';
import { useJailFor } from '#executor/git-jail/index.mjs';
import { openStore } from '#store/index.mjs';
import { storeExposure } from '#store/postgres-exposure.mjs';

import { STORE_STOP_MS } from './constants.mjs';
import { Shutdown } from './shutdown.mjs';
import { bootNode, loadNode } from './start-node.mjs';

/** @import { Daemon, DaemonOptions } from '#src/types.d.ts' */

/**
 * Boots one node: config, master key, store + migrations, services, seed,
 * node registration, API (TCP + unix socket), leader election, modules and
 * the core timers. Resolves once listening.
 *
 * @param {DaemonOptions} [options] - Where the config comes from, the log,
 * the modules and test overrides
 * @returns {Promise<Daemon>} The running daemon
 */
export const startDaemon = async (options = {}) => {
  // Taken first, before anything starts a process: the variables must not
  // reach one, and the descriptors are close-on-exec already (Node marks
  // every inherited one so).
  const listenFds = takeListenFds(options.env ?? process.env);

  clearListenEnv(process.env);
  leadGroups();

  const node = await loadNode(options);
  const { config, log } = node;
  // Before anything can start a program, also on a node that runs no jobs now:
  // the folders of earlier ones are still there.
  if (config.executor.agentUser) {
    await useJailFor(node.paths, config.executor.agentUser);
  }
  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    synchronous: config.store.synchronous,
    log,
  });
  const exposure = storeExposure(config.store);

  if (exposure) {
    log.warn(`${exposure}. A later version will not start without either`);
  }

  const shutdown = new Shutdown(log, () => store.hurry(STORE_STOP_MS));

  shutdown.defer(() => store.close());
  // launchd kills the daemon's own group only, 20 s after it asked.
  if (process.platform === 'darwin') {
    shutdown.deferLast(endCommands);
  }

  try {
    const daemon = await bootNode(node, {
      options,
      store,
      shutdown,
      listenFds,
    });

    return daemon;
  } catch (error) {
    await shutdown.run('startup failed');

    throw error;
  }
};
