import { isVespiaryError } from "../core/errors.js";
import { DM_CONTEXT_NAMESPACE } from "./notifier.js";
import { REQUEST_MESSAGE_NAMESPACE } from "./router.js";

/** @import { Services } from '../services/index.js' */
/** @import { Person } from '../services/people.js' */
/** @import { Hub } from './hub.js' */

/** Replies older than this are not sent any more (a channel that was down for days would otherwise flood). */
const MAX_AGE_MS = 48 * 3_600_000;
const BATCH = 1000;

/**
 * The orchestrator answers a chat message by replying on its request; the answer goes back to the same chat: a DM
 * stays a DM, a group answer mentions only the asker and quotes their message. Each reply is sent once; a failed
 * send stays undelivered and is retried on the next sweep, unless the platform refused it for good (E_FORBIDDEN: the
 * person blocked the bot or left the group), which drops it.
 * @param {{ services: Services, hub: Hub, clock: { now: () => number }, log: import('pino').Logger }} deps
 */
export function createReplyRelay({ services, hub, clock, log }) {
  /** @param {string | null} personId */
  const personOf = async (personId) => {
    if (!personId) return null;
    try {
      return await services.people.get(personId);
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return null;
      throw error;
    }
  };

  /** @param {Awaited<ReturnType<Services['requests']['undeliveredReplies']>>[number]} reply */
  const deliver = async (reply) => {
    const runtime = reply.channelId ? hub.runtime(reply.channelId) : null;
    if (!runtime) {
      log.warn({ requestId: reply.requestId, channel: reply.channelId }, "reply for a channel that no longer exists");
      return "drop";
    }
    if (!runtime.platform || runtime.platform.status().status !== "connected") return "later";
    const person = await personOf(reply.personId);
    const platformId =
      person?.identities[/** @type {keyof Person['identities']} */ (runtime.config.platform)]?.[0] ?? null;
    if (reply.chatKind === "dm") {
      if (!platformId) return "drop";
      const text = hub.format(runtime, { kind: "info", text: reply.text, header: false });
      await runtime.platform.sendDm({ to: platformId, chatId: reply.chatId, text });
      if (person) {
        await services.kv.set(DM_CONTEXT_NAMESPACE, `${runtime.id}:${person.id}`, {
          at: clock.now(),
          kind: "info",
          text: reply.text.slice(0, 600),
        });
      }
    } else {
      const origin = await services.kv.get(REQUEST_MESSAGE_NAMESPACE, reply.requestId);
      const text = hub.format(runtime, { kind: "info", title: "Reply", text: reply.text });
      await runtime.platform.sendGroup({
        text,
        mentions: person && platformId ? [{ platformId, name: person.name }] : [],
        replyTo: origin?.channelId === runtime.id ? (origin.messageId ?? null) : null,
      });
    }
    runtime.stats.sent += 1;
    return "sent";
  };

  const sweepOnce = async () => {
    const replies = await services.requests.undeliveredReplies({ source: "chat", limit: BATCH });
    /** Channels that are down, and chats whose last send failed: later replies there wait, to keep their order. */
    /** @type {Set<string>} */
    const blocked = new Set();
    for (const reply of replies) {
      if (reply.source !== "chat" || !reply.channelId) continue;
      const chat = `${reply.channelId}:${reply.chatKind === "dm" ? (reply.chatId ?? reply.personId) : "group"}`;
      if (blocked.has(reply.channelId) || blocked.has(chat)) continue;
      if (clock.now() - reply.at > MAX_AGE_MS) {
        log.warn({ requestId: reply.requestId }, "reply too old to send, skipped");
        await services.requests.markDelivered(reply.id);
        continue;
      }
      const leading = await hub.leading();
      if (!leading) return;
      let outcome;
      try {
        outcome = await deliver(reply);
      } catch (error) {
        if (isVespiaryError(error) && error.code === "E_FORBIDDEN") {
          log.warn({ err: error, requestId: reply.requestId, channel: reply.channelId }, "reply refused, dropped");
          await services.requests.markDelivered(reply.id);
          continue;
        }
        log.warn({ err: error, channel: reply.channelId }, "reply not delivered, will retry");
        blocked.add(chat);
        continue;
      }
      if (outcome === "later") {
        blocked.add(reply.channelId);
        continue;
      }
      await services.requests.markDelivered(reply.id);
    }
  };

  /** @type {Promise<void> | null} */
  let inFlight = null;
  let again = false;

  return {
    /** Sweeps once; a call during a sweep runs one more pass after it and shares its promise. */
    sweep() {
      if (inFlight) {
        again = true;
        return inFlight;
      }
      inFlight = (async () => {
        try {
          do {
            again = false;
            await sweepOnce();
          } while (again);
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}
