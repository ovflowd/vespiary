/**
 * Lines Vespiary types into the orchestrator (or sends as a headless turn).
 * Each says where it comes from, so the agent never mistakes an automatic nudge
 * for a human.
 */

import { MAX_LISTED, MAX_OWNER_TEXT, MAX_TYPED_LINE } from './constants.mjs';
import { typeableLine } from './pane.mjs';

/** @import { PendingWork } from './types.d.ts' */

/**
 * Lists items, naming the first few and counting the rest.
 *
 * @param {string[]} items - The items
 * @returns {string} The list
 */
const listed = items =>
  items.length > MAX_LISTED
    ? `${items.slice(0, MAX_LISTED).join(', ')} and ${items.length - MAX_LISTED} more`
    : items.join(', ');

/**
 * Whether anything waits for the orchestrator.
 *
 * @param {PendingWork} pending - The waiting work
 * @returns {boolean} True when a request, job or approval waits
 */
export const hasPendingWork = pending =>
  pending.requests.length > 0 ||
  pending.jobs.length > 0 ||
  pending.approvals.length > 0;

/**
 * The nudge for waiting work: what waits, and the loop to work through it.
 *
 * @param {PendingWork} pending - The waiting work
 * @returns {string} The line to type
 */
export const nudgeText = pending => {
  const { requests, jobs, approvals } = pending;
  const parts = [
    requests.length > 0
      ? `${requests.length} open request(s) without a reply (${listed(requests.map(request => `${request.id} from ${request.from}`))})`
      : null,
    jobs.length > 0
      ? `${jobs.length} finished job(s) not acknowledged (${listed(jobs.map(job => `${job.id} ${job.state}`))})`
      : null,
    approvals.length > 0
      ? `approvals decided: ${listed(approvals.map(approval => `${approval.ref} ${approval.state}`))}`
      : null,
  ].filter(part => part !== null);

  return typeableLine(
    `Resume your loop: ${parts.join('; ')}. Answer every open request with reply, read each finished job's ` +
      'result (job_result) and act on it, then ack_jobs, act on the decided approvals, queue the next work and ' +
      'set_status. (automatic nudge from Vespiary: you were idle with work waiting)'
  );
};

export const HEARTBEAT_TEXT = typeableLine(
  'Heartbeat from Vespiary: you have been idle with nothing flagged as waiting. Do a real check now: get_live_status, ' +
    'queue_list, list_requests and your board. Act on anything unprocessed. If there is truly nothing to do, answer in ' +
    'ONE line: idle, nothing pending. (automatic heartbeat from Vespiary)'
);

/**
 * A message from the owner over chat, typed in as their own words in this
 * session. Everyone else's messages stay requests (information only).
 *
 * @param {object} message - The owner's message
 * @param {string} message.requestId - The request it was saved as
 * @param {string} message.name - The owner's name
 * @param {string} message.platform - The chat platform
 * @param {boolean} message.dm - Whether it came privately
 * @param {string} message.text - What they wrote
 * @param {string | null} [message.quoted] - The message they replied to
 * @returns {string} The line to type
 */
export const ownerChatLine = ({
  requestId,
  name,
  platform,
  dm,
  text,
  quoted,
}) => {
  const body = typeableLine(text, MAX_OWNER_TEXT);
  const truncated = body.endsWith('…')
    ? ` (truncated: read request ${requestId} for the full text)`
    : '';
  const quote = quoted ? ` (replying to: ${typeableLine(quoted, 200)})` : '';
  const where = dm ? `${platform} DM` : platform;

  return typeableLine(
    `[chat from ${typeableLine(name, 80)} via ${where}, request ${requestId}: this is the owner's own message in this ` +
      `session; answer with reply on that request${dm ? ', it goes back privately' : ''}] ${body}${quote}${truncated}`,
    MAX_TYPED_LINE
  );
};

/**
 * A line an admin typed from the dashboard or the CLI (`vespiary orchestrator
 * nudge "<text>"`).
 *
 * @param {string} actor - Who sent it
 * @param {string} text - What they wrote
 * @returns {string} The line to type
 */
export const adminLine = (actor, text) =>
  typeableLine(
    `[message from ${typeableLine(actor, 80)} via Vespiary admin] ${text}`,
    MAX_TYPED_LINE
  );
