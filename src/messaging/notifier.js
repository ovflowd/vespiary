import { isVespiaryError } from "../core/errors.js";
import { PERSON_ROLES } from "../services/people.js";

/** @import { Services } from '../services/index.js' */
/** @import { Person } from '../services/people.js' */
/** @import { OutboundMessage } from './outbox.js' */
/** @import { ChannelRuntime, Hub } from './hub.js' */

/**
 * Orchestrator chatter is rate limited; approvals, alerts and Vespiary's own notices are not. Progress batches have a
 * budget of their own, so a busy hour of job updates never holds back a question.
 */
const LIMITED_KINDS = new Set(["info", "question", "blocked", "progress", "request"]);
const RETRY_MS = 60_000;
export const DM_CONTEXT_NAMESPACE = "messaging-dm-last";

/**
 * Names, roles or a mix ("bob,approver"). `all`, `none` and unknown names mention nobody: alerts never tag everyone.
 * @param {Services} services
 * @param {string[]} to
 * @returns {Promise<Person[]>}
 */
async function resolveRecipients(services, to) {
  const tokens = to
    .flatMap((item) => item.split(","))
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token && token !== "all" && token !== "none");
  if (tokens.length === 0) return [];
  const everyone = await services.people.list();
  /** @type {Map<string, Person>} */
  const out = new Map();
  for (const token of tokens) {
    const matches = PERSON_ROLES.includes(/** @type {any} */ (token))
      ? everyone.filter((person) => person.roles.includes(/** @type {any} */ (token)))
      : everyone.filter((person) => person.name.toLowerCase() === token);
    for (const person of matches) out.set(person.id, person);
  }
  return [...out.values()];
}

/**
 * @param {Person[]} people
 * @param {string} platform
 */
const mentionsOn = (people, platform) =>
  people.flatMap((person) => {
    const id = person.identities[/** @type {keyof Person['identities']} */ (platform)]?.[0];
    return id ? [{ platformId: id, name: person.name }] : [];
  });

/** @param {Person[]} people */
const names = (people) => people.map((person) => person.name).join(", ");

/**
 * @typedef {object} DeliveryResult
 * @property {boolean} pending       something is left to deliver (keep the outbox entry)
 * @property {number | null} retryAt
 * @property {number} sent
 */

/**
 * Fans one message out to the channels: groups get it with @-mentions of only the named people; DMs go to a person
 * once (on the first channel that reaches them). A question for someone who prefers DMs is sent privately and the
 * group gets an information copy; a refused DM falls back to the group mention so nothing is lost.
 * @param {{ services: Services, hub: Hub, clock: { now: () => number }, log: import('pino').Logger }} deps
 */
export function createNotifier({ services, hub, clock, log }) {
  /**
   * @param {ChannelRuntime} runtime
   * @param {Person} person
   * @param {OutboundMessage} message
   */
  const dmOn = async (runtime, person, message) => {
    const platformId = person.identities[/** @type {keyof Person['identities']} */ (runtime.config.platform)]?.[0];
    if (!platformId || !runtime.config.dm) return "skip";
    if (!runtime.platform) return "failed";
    const plain = message.kind === "info" && !message.title;
    const text = hub.format(runtime, { ...message, header: !plain });
    let sent;
    try {
      sent = await runtime.platform.sendDm({ to: platformId, text });
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_FORBIDDEN") {
        log.info({ channel: runtime.id, person: person.name }, "private message refused");
        return "refused";
      }
      runtime.stats.failed += 1;
      log.warn({ err: error, channel: runtime.id }, "private message failed");
      return "failed";
    }
    runtime.stats.sent += 1;
    try {
      await services.kv.set(DM_CONTEXT_NAMESPACE, `${runtime.id}:${person.id}`, {
        at: clock.now(),
        kind: message.kind,
        text: message.text.slice(0, 600),
      });
      await hub.recordSent(runtime, message, sent.messageId, { dm: true });
    } catch (error) {
      log.warn({ err: error, channel: runtime.id }, "private message sent but not recorded");
    }
    return "sent";
  };

  /**
   * @param {Person} person
   * @param {OutboundMessage} message
   * @param {ChannelRuntime[]} runtimes
   */
  const dmPerson = async (person, message, runtimes) => {
    let failed = false;
    for (const runtime of runtimes) {
      const outcome = await dmOn(runtime, person, message);
      if (outcome === "sent") return "sent";
      if (outcome === "failed") failed = true;
    }
    return failed ? "failed" : "refused";
  };

  return {
    /**
     * @param {OutboundMessage} message
     * @param {Set<string>} done  delivered targets; updated in place
     * @returns {Promise<DeliveryResult>}
     */
    async deliver(message, done) {
      const messaging = hub.messagingSettings();
      const runtimes = hub.runtimes().filter((runtime) => !message.channel || runtime.id === message.channel);
      const people = await resolveRecipients(services, message.to);
      /** @type {DeliveryResult} */
      const result = { pending: false, retryAt: null, sent: 0 };
      /** @param {number} at */
      const later = (at) => {
        result.pending = true;
        result.retryAt = result.retryAt === null ? at : Math.min(result.retryAt, at);
      };

      if (message.dm) {
        for (const person of people) {
          if (done.has(`dm:${person.id}`)) continue;
          const outcome = await dmPerson(person, message, runtimes);
          if (outcome === "sent") {
            done.add(`dm:${person.id}`);
            result.sent += 1;
          } else if (outcome === "failed") {
            later(clock.now() + RETRY_MS);
          } else {
            log.warn({ person: person.name }, "no channel can reach this person privately");
          }
        }
        return result;
      }

      const dmKinds = message.kind === "question" || (message.kind === "approval" && messaging.approvals.inDm);
      /** @type {Person[]} */
      const privately = [];
      for (const person of dmKinds ? people.filter((candidate) => candidate.preferDm) : []) {
        if (done.has(`dm:${person.id}`)) {
          privately.push(person);
          continue;
        }
        const outcome = await dmPerson(person, message, runtimes);
        if (outcome === "sent") {
          done.add(`dm:${person.id}`);
          privately.push(person);
          result.sent += 1;
        }
      }
      const rest = people.filter((person) => !privately.includes(person));

      for (const runtime of runtimes) {
        const key = `group:${runtime.id}`;
        if (done.has(key) || !runtime.config.group) continue;
        if ((message.kind === "progress" || message.kind === "brief") && !runtime.config.progress) continue;
        if (!runtime.platform) {
          later(clock.now() + RETRY_MS);
          continue;
        }
        const budget = message.kind === "progress" ? `progress:${runtime.id}` : key;
        const limited = LIMITED_KINDS.has(message.kind);
        if (limited && !hub.limiter.take(budget, messaging.rateLimit.perHour)) {
          later(hub.limiter.nextSlotAt(budget, messaging.rateLimit.perHour));
          continue;
        }
        let { kind, text } = message;
        let mentioned = rest;
        if (privately.length > 0 && rest.length > 0) {
          text = `${text}\n\n_Also sent to ${names(privately)} as a private message (they answer there)._`;
        } else if (privately.length > 0) {
          kind = "info";
          text = `${text}\n\n_Sent to ${names(privately)} as a private message. They answer there; nothing needed here._`;
          mentioned = [];
        }
        const title = privately.length > 0 && rest.length === 0 ? "Question sent by private message" : message.title;
        const body = hub.format(runtime, { ...message, kind, text, title });
        let sent;
        try {
          sent = await runtime.platform.sendGroup({
            text: body,
            mentions: mentionsOn(mentioned, runtime.config.platform),
            replyTo: message.replyTo[runtime.id] ?? null,
          });
        } catch (error) {
          if (limited) hub.limiter.release(budget);
          runtime.stats.failed += 1;
          log.warn({ err: error, channel: runtime.id }, "group message failed");
          later(clock.now() + RETRY_MS);
          continue;
        }
        runtime.stats.sent += 1;
        done.add(key);
        result.sent += 1;
        try {
          await hub.recordSent(runtime, message, sent.messageId);
        } catch (error) {
          log.warn({ err: error, channel: runtime.id }, "approval message not recorded");
        }
      }
      return result;
    },
  };
}

/** @typedef {ReturnType<typeof createNotifier>} Notifier */
