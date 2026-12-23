import { MINUTE_MS, SECOND_MS } from '#core/constants.mjs';
import { every } from '#core/schedule.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */

/** Events after which an alert may no longer be true. */
const TRIGGERS = new Set([
  'alert',
  'job.review',
  'job.succeeded',
  'job.failed',
  'job.cancelled',
  'request.replied',
  'request.closed',
  'node.left',
  'orchestrator.state',
  'source.updated',
  'leader.changed',
]);

/**
 * Closes alerts that are no longer true, once per store: on the leader, and on
 * a satellite, which never leads but keeps a store of its own. A pass follows
 * shortly after an event that may end an alert, and every minute for what
 * changes without one.
 *
 * @param {{ delayMs?: number, intervalMs?: number }} [options] - How long
 * events gather before a pass, and the time between passes without any
 * @returns {Module} The module
 */
export const createAlertsModule = ({
  delayMs = SECOND_MS,
  intervalMs = MINUTE_MS,
} = {}) => {
  /** @type {(() => void) | undefined} */
  let release;

  return {
    name: 'alerts',

    /**
     * Checks every open alert once, then keeps watching.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start({ services, events, log, config, isLeader }) {
      /** @type {NodeJS.Timeout | undefined} */
      let pending;

      /**
       * Logs a failed pass; the next one tries again.
       *
       * @param {unknown} err - What the pass threw
       * @returns {void}
       */
      const onError = err => log.warn({ err }, 'could not check the alerts');

      /**
       * Runs one pass.
       *
       * @returns {Promise<void>}
       */
      const pass = async () => {
        pending = undefined;
        const satellite = config.cluster.mode === 'satellite';
        if (!isLeader() && !satellite) {
          return;
        }
        try {
          await services.eventsLog.sweepAlerts({ satellite });
        } catch (error) {
          onError(error);
        }
      };

      const off = events.on('*', ({ type }) => {
        if (TRIGGERS.has(type)) {
          pending ??= setTimeout(() => void pass(), delayMs);
        }
      });
      const timer = every(intervalMs, pass, onError);

      /**
       * Drops the subscription and both timers.
       *
       * @returns {void}
       */
      release = () => {
        off();
        clearInterval(timer);
        clearTimeout(pending);
      };
      await pass();
    },

    /**
     * Stops watching.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      release?.();
    },
  };
};
