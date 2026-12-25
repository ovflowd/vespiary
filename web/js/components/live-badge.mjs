import { classes, html } from '../lib/html.mjs';
import { connection, CONNECTION_TEXT } from '../lib/live.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { ConnectionState, Markup } from '../types.d.ts' */

/** @type {Record<ConnectionState, import('../types.d.ts').Tone>} */
const TONES = { open: 'ok', connecting: 'warn', offline: 'danger' };

/** What each state of the stream means for the view, in its tooltip. */
const DETAILS = Object.freeze({
  open: 'New events appear as they happen.',
  connecting:
    'Reconnecting to the event stream. New events appear once it’s back.',
  offline:
    'The event stream dropped. Vespiary retries in a few seconds, and nothing new appears until then.',
});

/**
 * Whether a live view is receiving events: a badge whose dot pulses gently
 * while the stream is open and stands still otherwise, beside the word the
 * sidebar uses for the same state, so the state never rests on colour or
 * motion alone. With `toggle` it is a button that pauses the view.
 *
 * @param {{ state?: ConnectionState, paused?:boolean, toggle?:()=>void }} props - The state of the event stream
 * @returns {Markup} The indicator
 */
export const LiveBadge = ({ state = connection.value, paused, toggle }) => {
  const known = Object.hasOwn(CONNECTION_TEXT, state) ? state : 'connecting';
  const look = classes(
    'badge',
    paused ? 'neutral' : `live-badge ${TONES[known]}`
  );
  const status = paused ? 'Paused' : CONNECTION_TEXT[known];
  const text = paused
    ? status
    : html`<span class=${classes('live-indicator', known)} aria-hidden="true"
          ><span class="live-dot"></span></span
        >${status}`;
  if (!toggle) {
    return html`<${Tooltip} content=${DETAILS[known]} description=${null}
      ><span class=${look}
        >${text}<span class="sr-only">. ${DETAILS[known]}</span></span
      ><//
    >`;
  }
  const name = `${status} – ${paused ? 'resume' : 'pause'} live updates`;
  return html`<${Tooltip}
    content=${paused ? name : 'Pause live updates'}
    toggleOnClick=${false}
  >
    <button type="button" class=${look} aria-label=${name} onClick=${toggle}>
      ${text}
    </button>
  <//>`;
};
