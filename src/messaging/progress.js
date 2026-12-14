import { isVespiaryError } from "../core/errors.js";
import { TRUSTED_ROLES } from "../services/people.js";
import { shortId, stamp, truncate } from "./format.js";
import { THUMBS_DOWN, THUMBS_UP } from "./intent.js";
import { enqueueInternal } from "./outbox.js";

/** @import { Services } from '../services/index.js' */
/** @import { EventBus, VespiaryEvent } from '../core/events.js' */
/** @import { Hub } from './hub.js' */

const LEVELS = Object.freeze({ quiet: 0, normal: 1, verbose: 2 });
const BATCH_MS = 5000;
const UNANSWERED_CHECK_MS = 60_000;
const CHAT_WAIT_MS = 30 * 60_000;
const REQUEST_WAIT_MS = 60 * 60_000;
const UNANSWERED_GAP_MS = 15 * 60_000;
const UNANSWERED_SHOWN = 6;
const ANNOUNCED_KEPT = 500;
export const APPROVAL_MESSAGES_NAMESPACE = "messaging-approval-messages";

/** Alert levels map onto progress levels: errors even when quiet, warnings at normal, info only when verbose. */
const ALERT_LEVEL = Object.freeze({ error: 0, critical: 0, warn: 1, warning: 1, info: 2 });

/** @param {string} id */
const short = (id) => `\`${shortId(id)}\``;

const DETAIL_SHOWN = 300;

/**
 * An approval detail as a code span. A backtick would end the span early (chat markup has no escape for it), so it
 * becomes a look-alike; a cut is spelled out, so nobody approves a command believing they saw all of it.
 * @param {unknown} value
 */
const detailValue = (value) => {
  const text = (typeof value === "string" ? value : JSON.stringify(value)).replaceAll("`", "\u02CB");
  if (text.length <= DETAIL_SHOWN) return `\`${text}\``;
  return `\`${text.slice(0, DETAIL_SHOWN)}\` … (+${text.length - DETAIL_SHOWN} more characters)`;
};

/**
 * Turns bus events into chat: job and orchestrator progress (batched, per `progress.level`, to channels with
 * `progress: true`), alerts, approval announcements and outcomes, and the "requests waiting" reminder.
 * @param {{ services: Services, hub: Hub, events: EventBus, clock: { now: () => number },
 *   log: import('pino').Logger, batchMs?: number }} deps
 */
export function createProgressReporter({ services, hub, events, clock, log, batchMs = BATCH_MS }) {
  /** @type {string[]} */
  let lines = [];
  let skipped = 0;
  /** @type {(() => void)[]} */
  const unsubscribe = [];
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  /** @type {string | null} */
  let lastOrchestratorState = null;
  /** @type {string[]} */
  let announced = [];
  let lastUnansweredAt = 0;
  let chain = Promise.resolve();

  const level = () => LEVELS[hub.messagingSettings().progress.level];

  /** @param {string} id */
  const jobTitle = async (id) => {
    try {
      const job = await services.jobs.get(id);
      return truncate(job.title, 80);
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return "";
      throw error;
    }
  };

  /**
   * @param {VespiaryEvent} event
   * @returns {Promise<[number, string] | null>}  minimum level and the line
   */
  const describe = async (event) => {
    const data = /** @type {Record<string, any>} */ (event.data);
    const jobId = typeof data.jobId === "string" ? data.jobId : null;
    let job = "";
    if (jobId && event.type.startsWith("job.") && event.type !== "job.progress") {
      let title = typeof data.title === "string" ? truncate(data.title, 80) : "";
      if (!title) title = await jobTitle(jobId);
      job = `${short(jobId)} ${title}`.trim();
    }
    switch (event.type) {
      case "job.queued":
        return [2, `\u2795 Queued ${job}`];
      case "job.started":
        return [2, `\u25B6\uFE0F Started ${job}`];
      case "job.progress":
        return [2, `\u{1F4AC} ${jobId ? short(jobId) : ""}: ${truncate(String(data.text ?? ""), 200)}`];
      case "job.succeeded":
        return [1, `\u2705 Done ${job}`];
      case "job.failed":
        return [1, `\u274C Failed ${job}${data.error ? `: ${truncate(String(data.error), 160)}` : ""}`];
      case "job.requeued":
        return [2, `\u{1F501} Back in the queue (${String(data.reason ?? "retry")}) ${job}`];
      case "job.parked":
        return data.reason === "held"
          ? [2, `\u23F8\uFE0F Held ${job}`]
          : [0, `\u23F8\uFE0F Parked after its last attempt, needs a human: ${job}`];
      case "job.cancelled":
        return [2, `\u{1F6D1} Cancelled ${job}`];
      case "queue.cleared":
        return [1, `\u{1F9F9} Queue cleared: ${Number(data.count ?? 0)} job(s)`];
      case "orchestrator.state": {
        const state = String(data.state ?? "unknown");
        if (state === lastOrchestratorState) return null;
        lastOrchestratorState = state;
        const min = state === "stale" || state === "failed" ? 0 : state === "stopped" ? 1 : 2;
        return [min, `\u{1F9E0} Orchestrator ${state}${data.detail ? `: ${truncate(String(data.detail), 160)}` : ""}`];
      }
      case "orchestrator.restarted":
        return [1, "\u{1F504} Orchestrator restarted"];
      case "orchestrator.nudged":
        return [2, "\u{1F449} Orchestrator nudged"];
      case "node.joined":
        return [2, `\u{1F5A5}️ Node ${String(data.name ?? data.nodeId)} joined`];
      case "node.left":
        return [1, `\u{1F5A5}️ Node ${String(data.name ?? data.nodeId)} left`];
      case "node.draining":
        return [1, `\u{1F5A5}️ Node ${String(data.nodeId)} ${data.draining ? "draining" : "back in service"}`];
      default:
        return null;
    }
  };

  /** @param {VespiaryEvent} event */
  const announceApproval = async (event) => {
    const approval = await services.approvals.get(String(event.data.approvalId ?? event.subjectId));
    if (approval.state !== "pending") return;
    const settings = await services.settings.get("instance");
    const detail = Object.entries(approval.detail)
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .slice(0, 6)
      .map(([key, value]) => `- ${key}: ${detailValue(value)}`);
    const how = hub.messagingSettings().approvals.reactions
      ? `, quote this message with yes/no, or react ${THUMBS_UP}/${THUMBS_DOWN}`
      : " or quote this message with yes/no";
    const text = [
      `**${truncate(approval.summary, 400)}**`,
      `Requested by ${approval.requestedBy}${approval.jobId ? ` for job ${short(approval.jobId)}` : ""} (${approval.kind}).`,
      ...detail,
      "",
      `Answer \`yes ${approval.ref}\` or \`no ${approval.ref}\`${how}. Expires at ${stamp(approval.expiresAt, settings.timezone)}.`,
    ].join("\n");
    await enqueueInternal(services, { kind: "approval", text, ref: approval.ref, to: [...TRUSTED_ROLES] }, clock.now());
  };

  /**
   * Every channel that carried the approval hears how it ended, except the one it was answered in: that one has the
   * answer's own acknowledgement already.
   * @param {VespiaryEvent} event
   */
  const approvalOutcome = async (event) => {
    const data = /** @type {Record<string, any>} */ (event.data);
    const via = typeof data.via === "string" ? data.via : null;
    const decidedIn = event.type === "approval.decided" && via ? hub.runtime(via.split(":")[1] ?? "") : null;
    const approvalId = String(data.approvalId ?? event.subjectId);
    const sentTo = await services.kv.get(APPROVAL_MESSAGES_NAMESPACE, approvalId);
    if (!sentTo) return;
    const ref = `\`${String(data.ref)}\``;
    /** @type {{ kind: 'approved' | 'rejected' | 'expired' | 'info', text: string }} */
    let notice;
    if (event.type === "approval.expired") {
      notice = { kind: "expired", text: `Ref ${ref} expired without an answer, so the action was denied.` };
    } else if (data.state === "cancelled") {
      notice = { kind: "info", text: `Ref ${ref} was withdrawn; nothing to answer.` };
    } else {
      const verdict = data.approved ? "approved" : "denied";
      notice = {
        kind: data.approved ? "approved" : "rejected",
        text: `Ref ${ref} was ${verdict} by ${String(data.by ?? "someone")}${via ? ` via ${via}` : ""}.`,
      };
    }
    await enqueueInternal(
      services,
      { ...notice, replyTo: sentTo },
      clock.now(),
      decidedIn ? [`group:${decidedIn.id}`] : [],
    );
    await services.kv.delete(APPROVAL_MESSAGES_NAMESPACE, approvalId);
  };

  /** @param {VespiaryEvent} event */
  const onAlert = async (event) => {
    const data = /** @type {Record<string, any>} */ (event.data);
    const alertLevel = ALERT_LEVEL[/** @type {keyof typeof ALERT_LEVEL} */ (String(data.level ?? "warn"))] ?? 1;
    if (alertLevel > level()) return;
    const text = truncate(String(data.text ?? data.kind ?? "alert"), 2000);
    await enqueueInternal(
      services,
      {
        kind: "alert",
        text,
        title: data.kind ? `Alert: ${String(data.kind)}` : null,
        to: alertLevel === 0 ? ["owner"] : [],
      },
      clock.now(),
    );
  };

  /** @param {VespiaryEvent} event */
  const handle = async (event) => {
    switch (event.type) {
      case "approval.requested":
        await announceApproval(event);
        return;
      case "approval.decided":
      case "approval.expired":
        await approvalOutcome(event);
        return;
      case "alert":
        await onAlert(event);
        return;
    }
    const described = await describe(event);
    if (described && described[0] <= level()) lines.push(described[1]);
  };

  const flush = async () => {
    if (lines.length === 0) return;
    const batch = lines;
    lines = [];
    const note = skipped > 0 ? `\n_(${skipped} earlier update(s) skipped by the rate limit)_` : "";
    const result = await hub.notifyNow({ kind: "progress", text: `${batch.join("\n")}${note}` });
    if (result.pending) skipped += batch.length;
    else skipped = 0;
  };

  const checkUnanswered = async () => {
    if (level() < 1 || clock.now() - lastUnansweredAt < UNANSWERED_GAP_MS) return;
    const candidates = await services.requests.unanswered(CHAT_WAIT_MS);
    const waiting = candidates.filter(
      (request) =>
        !announced.includes(request.id) &&
        (request.source === "chat" || clock.now() - request.createdAt >= REQUEST_WAIT_MS),
    );
    if (waiting.length === 0) return;
    lastUnansweredAt = clock.now();
    const shown = waiting
      .slice(0, UNANSWERED_SHOWN)
      .map((request) => `- ${short(request.id)} ${truncate(request.title, 70)} _(${request.fromLabel})_`);
    const more = waiting.length > UNANSWERED_SHOWN ? [`_... and ${waiting.length - UNANSWERED_SHOWN} more_`] : [];
    await enqueueInternal(
      services,
      {
        kind: "request",
        text: [
          `**${waiting.length}** request(s) waiting for the orchestrator for 30 min or more:`,
          ...shown,
          ...more,
        ].join("\n"),
      },
      clock.now(),
    );
    announced = [...announced, ...waiting.map((request) => request.id)].slice(-ANNOUNCED_KEPT);
  };

  /** @param {() => Promise<void>} fn */
  const serial = (fn) => {
    chain = chain.then(fn).catch((error) => log.warn({ err: error }, "progress reporter step failed"));
    return chain;
  };

  return {
    start() {
      for (const pattern of ["job.*", "queue.*", "orchestrator.*", "node.*", "approval.*", "alert"]) {
        unsubscribe.push(events.on(pattern, (event) => void serial(() => handle(event))));
      }
      const flushTimer = setInterval(() => void serial(flush), batchMs);
      const checkTimer = setInterval(() => void serial(checkUnanswered), UNANSWERED_CHECK_MS);
      flushTimer.unref();
      checkTimer.unref();
      timers.push(flushTimer, checkTimer);
    },

    async stop() {
      for (const off of unsubscribe.splice(0)) off();
      for (const timer of timers.splice(0)) clearInterval(timer);
      await chain;
    },

    /** Runs pending work now (tests, shutdown). */
    async flush() {
      await serial(flush);
    },

    async checkUnanswered() {
      await serial(checkUnanswered);
    },

    /** Resolves once every event received so far has been handled. */
    idle() {
      return chain;
    },
  };
}
