import { oneLine } from "./pane.js";

/**
 * Lines Vespiary types into the orchestrator (or sends as a headless turn). Each says where it comes from, so the
 * agent never mistakes an automatic nudge for a human.
 */

/**
 * @typedef {object} PendingWork
 * @property {{ id: string, from: string, title: string }[]} requests   open requests nobody replied to
 * @property {{ id: string, state: string, title: string }[]} jobs      finished jobs not acknowledged (ack_jobs)
 * @property {{ ref: string, state: string, summary: string }[]} approvals  decided approvals it asked for
 */

const MAX_LISTED = 5;

/**
 * @param {string[]} items
 */
const listed = (items) =>
  items.length > MAX_LISTED
    ? `${items.slice(0, MAX_LISTED).join(", ")} and ${items.length - MAX_LISTED} more`
    : items.join(", ");

/**
 * @param {PendingWork} pending
 */
export function nudgeText(pending) {
  /** @type {string[]} */
  const parts = [];
  if (pending.requests.length > 0) {
    parts.push(
      `${pending.requests.length} open request(s) without a reply (${listed(pending.requests.map((request) => `${request.id} from ${request.from}`))})`,
    );
  }
  if (pending.jobs.length > 0) {
    parts.push(
      `${pending.jobs.length} finished job(s) not acknowledged (${listed(pending.jobs.map((job) => `${job.id} ${job.state}`))})`,
    );
  }
  if (pending.approvals.length > 0) {
    parts.push(
      `approvals decided: ${listed(pending.approvals.map((approval) => `${approval.ref} ${approval.state}`))}`,
    );
  }
  return oneLine(
    `Resume your loop: ${parts.join("; ")}. Answer every open request with reply, read each finished job's ` +
      "result (job_result) and act on it, then ack_jobs, act on the decided approvals, queue the next work and " +
      "set_status. (automatic nudge from Vespiary: you were idle with work waiting)",
  );
}

export const HEARTBEAT_TEXT = oneLine(
  "Heartbeat from Vespiary: you have been idle with nothing flagged as waiting. Do a real check now: get_live_status, " +
    "queue_list, list_requests and your board. Act on anything unprocessed. If there is truly nothing to do, answer in " +
    "ONE line: idle, nothing pending. (automatic heartbeat from Vespiary)",
);

/**
 * A message from the owner over chat, typed in as their own words in this session (legacy: the owner's verified
 * phone). Everyone else's messages stay requests (information only).
 * @param {{ requestId: string, name: string, platform: string, dm: boolean, text: string, quoted?: string | null }} message
 */
export function ownerChatLine({ requestId, name, platform, dm, text, quoted }) {
  const body = oneLine(text, 1200);
  const truncated = body.endsWith("…") ? ` (truncated: read request ${requestId} for the full text)` : "";
  const quote = quoted ? ` (replying to: ${oneLine(quoted, 200)})` : "";
  const where = dm ? `${platform} DM` : platform;
  return oneLine(
    `[chat from ${oneLine(name, 80)} via ${where}, request ${requestId}: this is the owner's own message in this ` +
      `session; answer with reply on that request${dm ? ", it goes back privately" : ""}] ${body}${quote}${truncated}`,
    1700,
  );
}

/**
 * A line an admin typed from the dashboard or the CLI (`vespiary orchestrator nudge "<text>"`).
 * @param {string} actor
 * @param {string} text
 */
export function adminLine(actor, text) {
  return oneLine(`[message from ${oneLine(actor, 80)} via Vespiary admin] ${text}`, 1700);
}
