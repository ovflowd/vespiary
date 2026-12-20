/**
 * Lines Vespiary types into the orchestrator (or sends as a headless turn).
 * Each says where it comes from, so the agent never mistakes an automatic nudge
 * for a human.
 */

import { agoInWords } from '#core/time.mjs';
import { FINISHED_STATES } from '#services/constants.mjs';

import { matchesTurn } from './composer.mjs';
import { MAX_LISTED, MAX_TYPED_LINE } from './constants.mjs';
import { pasteableText, typeableLine } from './pane.mjs';

/** @import { PendingWork } from './types.d.ts' */

/** @param {string} id - Generated request or job identifier */
export const wakeId = id =>
  /^[rj]_[0-9a-hjkmnp-tv-z]{22}$/u.test(id) ? id : '(unknown id)';

/** @param {string} ref - Generated approval reference */
export const validRef = ref =>
  /^(?:[A-HJKMNP-TV-Z2-9]{4}|[A-HJKMNP-TV-Z2-9]{6})$/u.test(ref);

/** @param {{ref:string,state:string}} approval - Decision to announce */
export const validDecision = approval =>
  validRef(approval.ref) &&
  ['approved', 'denied', 'expired', 'cancelled'].includes(approval.state);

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

const NUDGE_END =
  ". Use list_requests and answer every open request with reply, read each finished job's " +
  'result (job_result) and act on it, then ack_jobs, act on the decided approvals, queue the next work and ' +
  'set_status. (automatic nudge from Vespiary: you were idle with work waiting)';
const requestActions =
  'Within this wake, use list_requests (waiting_on=agent) and request_reply, request_close or request_escalate with a reason for every waiting request.';

/** Format queue context using only trusted identifiers and elapsed time.
 * @param {PendingWork['requests']} requests - Assigned queue
 */
const requestLine = requests =>
  requests.length
    ? `${requests.length} open request(s) without a reply (${listed(requests.map(request => `${wakeId(request.id)} [${agoInWords(request.ageMs ?? 0)}]`))})`
    : '';

/** @param {PendingWork['requests']} requests - Assigned queue */
const requestWake = requests =>
  requests.length ? `${requestLine(requests)}. ${requestActions}` : '';

/** Prepend the queue to a direct message without truncating the message.
 * @param {PendingWork['requests']} requests - Assigned queue
 * @param {string} text - Owner or admin message
 */
export const withRequestWake = (requests, text) =>
  [requestWake(requests), text].filter(Boolean).join('\n\n');

/**
 * The nudge for waiting work: what waits, and the loop to work through it.
 *
 * @param {PendingWork} pending - The waiting work
 * @returns {string} The line to type
 */
export const nudgeText = pending => {
  const { requests, jobs, approvals } = pending;
  const parts = [
    requestLine(requests),
    jobs.length > 0
      ? `${jobs.length} finished job(s) not acknowledged (${listed(jobs.map(job => `${wakeId(job.id)} ${FINISHED_STATES.find(state => state === job.state) ?? 'finished'}`))})`
      : null,
    approvals.length > 0
      ? `approvals decided: ${listed(approvals.filter(validDecision).map(approval => `${approval.ref} ${approval.state}`))}`
      : null,
  ].filter(Boolean);

  return typeableLine(
    `Resume your loop: ${parts.join('; ')}. ${requests.length ? `${requestActions} ` : ''}Read each finished job's ` +
      'result (job_result) and act on it, then ack_jobs, act on the decided approvals, queue the next work and ' +
      'set_status. (automatic nudge from Vespiary: you were idle with work waiting)'
  );
};

/**
 * The one nudge after a usage limit's reset: the CLI tries again only on a new
 * prompt.
 *
 * @param {PendingWork} pending - The waiting work
 * @returns {string} The line to type
 */
export const usageRetryText = pending => {
  const waiting = hasPendingWork(pending)
    ? ` Waiting: ${pending.requests.length} open request(s), ${pending.jobs.length} finished job(s) not acknowledged, ${pending.approvals.length} decided approval(s).`
    : '';

  return typeableLine(
    `Your usage limit should have reset. Pick up your loop where it stopped: get_live_status, list_requests and ` +
      `queue_list, answer what waits, then set_status.${waiting} ${requestWake(pending.requests)} (automatic retry from Vespiary after your usage limit)`
  );
};

export const HEARTBEAT_TEXT = typeableLine(
  'Heartbeat from Vespiary: you have been idle with nothing flagged as waiting. Do a real check now: get_live_status, ' +
    'queue_list, list_requests and your board. Act on anything unprocessed. If there is truly nothing to do, answer in ' +
    'ONE line: idle, nothing pending. (automatic heartbeat from Vespiary)'
);

/**
 * A message from the owner over chat, given to the session as their own words.
 * Everyone else's messages stay requests (information only). The header is one
 * line; the message follows it whole, with its line breaks, so nothing the
 * owner wrote is cut.
 *
 * @param {object} message - The owner's message
 * @param {string} message.requestId - The request it was saved as
 * @param {string} message.name - The owner's name
 * @param {string} message.platform - The chat platform
 * @param {boolean} message.dm - Whether it came privately
 * @param {string} message.text - What they wrote
 * @param {string | null} [message.quoted] - The message they replied to
 * @returns {string} The text to paste or send
 */
export const ownerChatMessage = ({
  requestId,
  name,
  platform,
  dm,
  text,
  quoted,
}) => {
  const where = dm ? `${platform} DM` : platform;
  const header = typeableLine(
    `[chat from ${typeableLine(name, 80)} via ${where}, request ${requestId}: this is the owner's own message in this ` +
      `session; answer with reply on that request${dm ? ', it goes back privately' : ''}]`,
    MAX_TYPED_LINE
  );
  const quote = quoted ? `\n\n(replying to: ${typeableLine(quoted, 200)})` : '';

  return `${header}\n\n${pasteableText(text)}${quote}`;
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

/**
 * The line a nudge types: the admin's text, else the standard nudge for the
 * waiting work, else a heartbeat.
 *
 * @param {{ by: string, text?: string }} options - Who nudges, and their text
 * @param {PendingWork} pending - The waiting work
 * @returns {string} The line
 */
export const nudgeLine = ({ by, text }, pending) => {
  if (text) {
    return withRequestWake(pending.requests, adminLine(by, text));
  }

  return hasPendingWork(pending) ? nudgeText(pending) : HEARTBEAT_TEXT;
};

/**
 * Tells a running session that the orchestrators beside it changed: it read
 * its instructions only when it started, so it would go on with the old team
 * (treating `set_status` as the whole board, not claiming work) until a
 * restart.
 *
 * @param {{ self: string, peers: string[], fileName: string }} team - This
 * orchestrator, every enabled one, and its instructions file
 * @returns {string} The line to type
 */
export const teamChangedText = ({ self, peers, fileName }) => {
  const others = peers.filter(peer => peer !== self);
  const now =
    others.length === 0
      ? 'You are now the only orchestrator: list_requests and the nudges cover all the work again, and set_status ' +
        'writes the whole board.'
      : `You are orchestrator ${self}, and ${others.join(', ')} now ${others.length === 1 ? 'runs' : 'run'} beside you: ` +
        'list_requests shows only your share, claim_work before you plan anything, and set_status writes only your ' +
        'section of the board.';

  return typeableLine(
    `The orchestrators changed. ${now} Re-read ${fileName} ("Other orchestrators") before going on. (automatic ` +
      'notice from Vespiary)',
    MAX_TYPED_LINE
  );
};

// Claude wraps both between words and inside identifiers.
const compactEnd = NUDGE_END.replaceAll(/\s+/gu, '');
const legacyEnd = compactEnd.replace(',thenack_jobs,', '');

/**
 * Rebuild the generated spacing after parsing through soft wraps. A human
 * edit within a row must survive even if it only changed a space.
 * @param {string} part - One category of work without whitespace
 * @returns {string|null} The canonical category, or null for a draft
 */
const generatedPart = part => {
  const requests = /^(\d+)openrequest\(s\)withoutareply\((.+)\)$/u.exec(part);
  const jobs = /^(\d+)finishedjob\(s\)notacknowledged\((.+)\)$/u.exec(part);
  const approvals = /^approvalsdecided:(.+)$/u.exec(part);
  const list = requests?.[2] ?? jobs?.[2] ?? approvals?.[1];
  if (!list) {
    return null;
  }
  return formatItems(list, Boolean(requests), Boolean(jobs));
};

/**
 * @param {string} list - Compact generated list
 * @param {boolean} requests - Contains request ids
 * @param {boolean} jobs - Contains jobs with states
 */
const formatItems = (list, requests, jobs) => {
  const suffix = /and([1-9]\d*)more$/u.exec(list);
  const items = list.slice(0, suffix?.index).split(',');
  const count = items.length + Number(suffix?.[1] ?? 0);
  if (items.length !== Math.min(MAX_LISTED, count)) {
    return null;
  }
  const extra = suffix ? ` and ${suffix[1]} more` : '';
  if (
    requests &&
    items.every(id => /^r_(?:[0-9a-hjkmnp-tv-z]{22}|…)$/u.test(id))
  ) {
    return `${count} open request(s) without a reply (${items.join(', ')}${extra})`;
  }
  const pattern = jobs
    ? /^(j_[0-9a-hjkmnp-tv-z]{22})(succeeded|failed|cancelled|parked)$/u
    : /^([A-HJKMNP-TV-Z2-9]{4}(?:[A-HJKMNP-TV-Z2-9]{2})?)(approved|denied|expired|cancelled)$/u;
  if (!items.every(item => pattern.test(item))) {
    return null;
  }
  const formatted = items
    .map(item => item.replace(pattern, '$1 $2'))
    .join(', ');
  return jobs
    ? `${count} finished job(s) not acknowledged (${formatted}${extra})`
    : `approvals decided: ${formatted}${extra}`;
};

/**
 * Accept only complete automatic lines, including concatenated copies.
 * A marker alone could be a human quote.
 * @param {string | null} input - Live input without the pane footer
 */
export const pendingNudge = input => {
  const prefix = 'Resumeyourloop:';
  const compact = input?.replaceAll(/\s+/gu, '');
  if (!input || !compact?.startsWith(prefix)) {
    return false;
  }
  let expected = '';
  for (const copy of compact.slice(prefix.length).split(prefix)) {
    const end = copy.endsWith(compactEnd) ? compactEnd : legacyEnd;
    if (!copy.endsWith(end)) {
      return false;
    }
    const parts = copy.slice(0, -end.length).split(';').map(generatedPart);
    if (parts.includes(null)) {
      return false;
    }
    const tail =
      end === compactEnd
        ? NUDGE_END
        : NUDGE_END.replace(', then ack_jobs,', '');
    expected += `Resume your loop: ${parts.join('; ')}${tail}`;
  }
  return matchesTurn(input, expected);
};
