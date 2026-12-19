import { classes, html } from '../lib/html.mjs';
import { connection, CONNECTION_TEXT } from '../lib/live.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { ConnectionState, Markup } from '../types.d.ts' */

/** What each state of the stream means for the view, in its tooltip. */
const DETAILS = Object.freeze({
  open: 'New events appear as they happen.',
  connecting:
    'Reconnecting to the event stream. New events appear once it’s back.',
  offline:
    'The event stream dropped. Vespiary retries in a few seconds, and nothing new appears until then.',
});

/**
 * Whether a live view is receiving events: a dot that pulses gently while the
 * stream is open and stands still otherwise, beside the word the sidebar uses
 * for the same state, so the state never rests on colour or motion alone. What
 * the state means is its tooltip, which a tap and the keyboard reach too.
 *
 * @param {{ state?: ConnectionState }} props - The state of the event stream
 * @returns {Markup} The indicator
 */
export const LiveBadge = ({ state = connection.value }) => {
  const known = Object.hasOwn(CONNECTION_TEXT, state) ? state : 'connecting';

  return html`<${Tooltip} content=${DETAILS[known]}>
    <button type="button" class=${classes('live-indicator', known)}>
      <span class="live-dot" aria-hidden="true"></span>${CONNECTION_TEXT[known]}
    </button>
  <//>`;
};
