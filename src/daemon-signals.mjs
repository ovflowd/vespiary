import { SHUTDOWN_SIGNALS } from './constants.mjs';

/** @import { Logger } from 'pino' */
/** @import { DaemonOptions } from '#src/types.d.ts' */
/** @import { Shutdown } from './shutdown.mjs' */

/**
 * Shuts down on SIGTERM or SIGINT; a second signal exits at once.
 *
 * @param {Logger} log - The daemon log
 * @param {Shutdown} shutdown - The teardown
 * @param {DaemonOptions['exit']} exit - Ends the process on a second signal
 * @returns {void}
 */
export const handleSignals = (log, shutdown, exit) => {
  let signals = 0;

  /**
   * Starts the shutdown, or exits when one already runs.
   *
   * @param {NodeJS.Signals} signal - The signal received
   * @returns {void}
   */
  const onSignal = signal => {
    signals += 1;

    if (signals > 1) {
      log.warn({ signal }, 'second signal, exiting now');
      exit?.(1);

      return;
    }

    void shutdown.run(signal);
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, onSignal);
  }

  shutdown.deferLast(() => {
    for (const signal of SHUTDOWN_SIGNALS) {
      process.off(signal, onSignal);
    }
  });
};
