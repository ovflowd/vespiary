import { isVespiaryError } from "../core/errors.js";
import { enqueueNotification } from "./outbox.js";

/** @import { Services } from '../services/index.js' */
/** @import { EventBus } from '../core/events.js' */

const INTAKE_NAMESPACE = "messaging-intake";
const CURSOR_KEY = "notifyCursor";
/** On the very first start there is no cursor: older notifications are history, not something to send now. */
const FIRST_START_WINDOW_MS = 3_600_000;
const PAGE = 200;

/**
 * Moves `messaging.notify` events (MCP `notify_humans`, written on any node) into the outbox. A cursor in kv makes
 * a new leader pick up what was posted while no leader ran; delivery is at least once. A deposed leader stops
 * before its next page, so it does not queue what the new leader queues too.
 * @param {{ services: Services, events: EventBus, clock: { now: () => number }, log: import('pino').Logger,
 *   leading: () => Promise<boolean> }} deps
 */
export function createNotifyIntake({ services, events, clock, log, leading }) {
  /** @type {(() => void) | null} */
  let unsubscribe = null;
  /** @type {Promise<void> | null} */
  let inFlight = null;
  let again = false;

  const cursor = async () => {
    const stored = await services.kv.get(INTAKE_NAMESPACE, CURSOR_KEY);
    if (typeof stored === "number") return { after: stored, since: 0 };
    return { after: 0, since: clock.now() - FIRST_START_WINDOW_MS };
  };

  const passOnce = async () => {
    const start = await cursor();
    let after = start.after;
    for (;;) {
      const lead = await leading();
      if (!lead) return;
      const batch = await services.eventsLog.list({ after, types: ["messaging.notify"], limit: PAGE });
      for (const event of batch) {
        if (event.at >= start.since) {
          const { by: _by, ...input } = /** @type {Record<string, unknown>} */ (event.data);
          try {
            await enqueueNotification(services, /** @type {any} */ (input), { now: event.at });
          } catch (error) {
            if (!isVespiaryError(error) || error.code !== "E_INVALID") throw error;
            log.warn({ eventId: event.id, err: error }, "malformed notification skipped");
          }
        }
        after = event.id;
        await services.kv.set(INTAKE_NAMESPACE, CURSOR_KEY, after);
      }
      if (batch.length < PAGE) break;
    }
    if (after === 0 && start.after === 0) {
      const latest = await services.eventsLog.latest("messaging.notify");
      await services.kv.set(INTAKE_NAMESPACE, CURSOR_KEY, latest?.id ?? 0);
    }
  };

  /** Runs one pass; a call during a pass schedules one more and shares its promise. */
  const pass = () => {
    if (inFlight) {
      again = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        do {
          again = false;
          await passOnce();
        } while (again);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return {
    pass,

    async start() {
      unsubscribe = events.on("messaging.notify", () => {
        pass().catch((error) => log.warn({ err: error }, "notification intake failed"));
      });
      await pass();
    },

    async stop() {
      unsubscribe?.();
      unsubscribe = null;
      await inFlight?.catch(() => {});
    },
  };
}
