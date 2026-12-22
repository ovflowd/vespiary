import { clock } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { pageAllowed } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { Icon } from '../icons.mjs';
import { SkeletonText } from '../skeleton.mjs';

/** @import { ChatWait, Markup } from '../../types.d.ts' */

/** What holds the answer up, by cause. */
const REASONS = /** @type {const} */ ({
  stopped: 'The orchestrator is stopped.',
  login: 'The orchestrator is blocked: its account needs to sign in again.',
  setup: 'The orchestrator is blocked: its setup is not finished.',
  failed: 'The orchestrator is blocked: its last run failed.',
  prompt: 'The orchestrator is blocked: something is open at its prompt.',
  limit: 'The orchestrator is paused by its usage limit.',
  stale: 'The orchestrator is not responding.',
  busy: 'The orchestrator is busy.',
  owner: 'The orchestrator passed it to an owner.',
});

/**
 * Whether a cause is one someone clears on the orchestrator's page.
 *
 * @param {ChatWait['cause']} cause - The cause
 * @returns {boolean} True when that page helps
 */
const clearedThere = cause => cause !== 'busy' && cause !== 'owner';

/**
 * Why an answer is late and what happens to the message, in sentences.
 *
 * @param {ChatWait | null | undefined} waiting - The wait
 * @returns {string} The text, or '' while the answer is not late
 */
export const delayText = waiting => {
  if (!waiting?.cause) {
    return '';
  }

  const { cause, delivered, since } = waiting;
  const sent = `your ${clock(since)} message`;

  if (cause === 'owner') {
    return `Waiting for a person to answer ${sent}. ${REASONS.owner}`;
  }

  if (delivered) {
    return `Reply delayed. ${REASONS[cause]} It has ${sent}.`;
  }

  return `Reply delayed. ${REASONS[cause]} Vespiary saved ${sent} and delivers it when the orchestrator is ready.`;
};

/**
 * The end of the thread while an answer is owed: a placeholder at first, then
 * why it is late and where to look.
 *
 * @param {{ waiting: ChatWait }} props - The wait
 * @returns {Markup} The list item
 */
export const ChatWaiting = ({ waiting }) => {
  const text = delayText(waiting);

  if (!text) {
    return html`<li class="chat-working small muted">
      <${SkeletonText}
        count=${1}
        label=${waiting.delivered ? 'Working…' : 'Sending to the orchestrator…'}
      />
    </li>`;
  }

  return html`<li class="chat-delayed small">
    <${Icon} name="clock" />
    <div>
      <p>${text}</p>
      <p class="chat-delayed-actions">
        ${
          clearedThere(waiting.cause) && pageAllowed('/orchestrator')
            ? html`<a href=${href('/orchestrator')}>Open the orchestrator</a>`
            : null
        }
        <a href=${href(`/requests/${encodeURIComponent(waiting.requestId)}`)}
          >Open the request</a
        >
      </p>
    </div>
  </li>`;
};
