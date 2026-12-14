import { hasErrorCode } from '#core/errors.mjs';

import {
  INTAKE_CURSOR_KEY,
  INTAKE_FIRST_START_WINDOW_MS,
  INTAKE_NAMESPACE,
  INTAKE_PAGE,
} from './constants.mjs';
import { enqueueNotification } from './outbox.mjs';
import { createCoalescedRunner, runDetached } from './utils.mjs';

/** @import { Logger } from 'pino' */
/** @import { EventBus } from '#core/events.mjs' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Clock } from './types.d.ts' */

/**
 * @typedef {object} IntakeDeps
 * @property {Services} services - Store and event log
 * @property {EventBus} events - Bus that announces new notifications
 * @property {Clock} clock - Time source
 * @property {Logger} log - Logger
 * @property {() => Promise<boolean>} leading - Whether this node still leads
 */

/**
 * Where the intake resumes: after the stored cursor, or on the very first start
 * from an hour ago.
 *
 * @param {IntakeDeps} deps - Intake dependencies
 * @returns {Promise<{ after: number, since: number }>} Event id to read after,
 * and the oldest time to queue
 */
const readCursor = async ({ services, clock }) => {
  const stored = await services.kv.get(INTAKE_NAMESPACE, INTAKE_CURSOR_KEY);

  if (typeof stored === 'number') {
    return { after: stored, since: 0 };
  }

  return { after: 0, since: clock.now() - INTAKE_FIRST_START_WINDOW_MS };
};

/**
 * Queues one `messaging.notify` event; a malformed one is logged and skipped.
 *
 * @param {IntakeDeps} deps - Intake dependencies
 * @param {VespiaryEvent} event - The notify event
 * @returns {Promise<void>}
 */
const queueEvent = async ({ services, log }, event) => {
  const { by: _by, ...input } = /** @type {Record<string, unknown>} */ (
    event.data
  );

  try {
    await enqueueNotification(services, /** @type {any} */ (input), {
      now: event.at,
    });
  } catch (error) {
    if (!hasErrorCode(error, 'E_INVALID')) {
      throw error;
    }

    log.warn(
      { eventId: event.id, err: error },
      'malformed notification skipped'
    );
  }
};

/**
 * Reads notify events page by page from the cursor and queues them, moving the
 * cursor after each one.
 *
 * @param {IntakeDeps} deps - Intake dependencies
 * @returns {Promise<void>}
 */
const passOnce = async deps => {
  const { services, leading } = deps;
  const start = await readCursor(deps);
  let after = start.after;

  for (;;) {
    const lead = await leading();

    if (!lead) {
      return;
    }

    const batch = await services.eventsLog.list({
      after,
      types: ['messaging.notify'],
      limit: INTAKE_PAGE,
    });

    for (const event of batch) {
      if (event.at >= start.since) {
        await queueEvent(deps, event);
      }

      after = event.id;
      await services.kv.set(INTAKE_NAMESPACE, INTAKE_CURSOR_KEY, after);
    }

    if (batch.length < INTAKE_PAGE) {
      break;
    }
  }

  if (after === 0 && start.after === 0) {
    const latest = await services.eventsLog.latest('messaging.notify');

    await services.kv.set(INTAKE_NAMESPACE, INTAKE_CURSOR_KEY, latest?.id ?? 0);
  }
};

/**
 * Moves `messaging.notify` events (MCP `notify_humans`, written on any node)
 * into the outbox. A cursor in kv makes a new leader pick up what was posted
 * while no leader ran; delivery is at least once. A deposed leader stops before
 * its next page, so it does not queue what the new leader queues too.
 *
 * @param {IntakeDeps} deps - Intake dependencies
 * @returns {NotifyIntake} The intake
 */
export const createNotifyIntake = deps => {
  /** @type {(() => void) | null} */
  let unsubscribe = null;
  /** @type {Promise<void>} */
  let current = Promise.resolve();
  const run = createCoalescedRunner(() => passOnce(deps));

  /**
   * Runs one pass; a call during a pass schedules one more and shares its
   * promise.
   *
   * @returns {Promise<void>}
   */
  const pass = () => {
    current = run();

    return current;
  };

  return {
    pass,

    /**
     * Subscribes to new notifications and catches up on missed ones.
     *
     * @returns {Promise<void>}
     */
    async start() {
      unsubscribe = deps.events.on('messaging.notify', () => {
        runDetached(pass, error =>
          deps.log.warn({ err: error }, 'notification intake failed')
        );
      });
      await pass();
    },

    /**
     * Unsubscribes and waits for a pass in progress.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      unsubscribe?.();
      unsubscribe = null;

      try {
        await current;
      } catch {
        // Its failure was already reported to the caller that started it.
      }
    },
  };
};

/**
 * @typedef {object} NotifyIntake
 * @property {() => Promise<void>} pass - Runs (or joins) a pass
 * @property {() => Promise<void>} start - Subscribes and catches up
 * @property {() => Promise<void>} stop - Unsubscribes and waits
 */
