import { applyPendingRestore } from '#cli/store/pending.mjs';
import { clearListenEnv, takeListenFds } from '#core/activation.mjs';
import { invalid } from '#core/errors.mjs';
import { endCommands, leadGroups } from '#core/process-group.mjs';
import { withTimeout } from '#core/schedule.mjs';
import { useJailFor } from '#executor/git-jail/index.mjs';
import { SQLITE_READERS } from '#store/constants.mjs';
import { openStore } from '#store/index.mjs';
import {
  placeholderPassword,
  storeExposure,
} from '#store/postgres-exposure.mjs';

import { FAILED_STOP_MS, STORE_STOP_MS } from './constants.mjs';
import { Shutdown } from './shutdown.mjs';
import { bootNode, loadNode } from './start-node.mjs';

/** @import { Logger } from 'pino' */
/** @import { Daemon, DaemonOptions } from '#src/types.d.ts' */

/**
 * Stops the daemon after one of the store's threads ended or got stuck, with a
 * failure so the service manager starts it again: without the thread nothing
 * can be read or saved any more.
 *
 * @param {Error} error - Why it ended
 * @param {{ log: Logger, shutdown: Shutdown, exit: DaemonOptions['exit'] }}
 * daemon - The log, the teardown and the way out
 * @returns {Promise<void>}
 */
const stopWithoutStore = async (error, { log, shutdown, exit }) => {
  log.fatal({ err: error }, 'a database thread failed, so the daemon stops');
  // Not for good: a step that waits for the database would keep it from
  // being started again.
  await withTimeout(shutdown.run('a database thread failed'), FAILED_STOP_MS);
  exit?.(1);
};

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
  const placeholder = placeholderPassword(config.store);

  if (placeholder) {
    throw invalid(placeholder);
  }

  // Asked for on the dashboard: applied while nothing has the database open.
  const restored = await applyPendingRestore(node);
  const shutdown = new Shutdown(log, () => store.hurry(STORE_STOP_MS));
  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    synchronous: config.store.synchronous,
    readers: SQLITE_READERS,
    cache: config.store.cache,
    announce: true,
    /**
     * Stops the daemon.
     *
     * @param {Error} error - Why the thread failed
     * @returns {undefined}
     */
    onFailure: error => void stopWithoutStore(error, { log, shutdown, exit }),
    log,
  });
  /**
   * Ends the process, and not only once a database thread is done with a
   * statement that may never end: after a second signal, or without the store.
   *
   * @param {number} code - The status
   * @returns {void}
   */
  const exit = code => {
    // Without it nobody is about to end the process.
    if (options.exit) {
      store.abandon?.();
      options.exit(code);
    }
  };
  const exposure = storeExposure(config.store);

  if (exposure) {
    log.warn(`${exposure}. A later version will not start without either`);
  }

  shutdown.defer(() => store.close());
  // launchd kills the daemon's own group only, 20 s after it asked.
  if (process.platform === 'darwin') {
    shutdown.deferLast(endCommands);
  }

  try {
    const daemon = await bootNode(node, {
      restored,
      options: { ...options, exit },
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
