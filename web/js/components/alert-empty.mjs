import { html } from '../lib/html.mjs';
import { Empty } from './ui/empty.mjs';

/** @import { Markup } from '../types.d.ts' */

const messages = {
  All: ['No open alerts', 'New alerts will appear here.'],
  'Needs action': [
    'Nothing needs action',
    'Alerts that need your attention will appear here.',
  ],
  Info: [
    'No informational alerts',
    'Updates that need no action will appear here.',
  ],
  History: [
    'No past alerts',
    'Resolved and dismissed alerts will appear here.',
  ],
};

/** @param {string} filter - Selected chip
 * @param {string} query - Search text
 * @param {(() => void) | undefined} reset - Reset on the full alerts page
 * @returns {Markup} Empty state for the current view.
 */
export const emptyAlerts = (filter, query, reset) => {
  if (!reset) {
    return html`<p class="muted small">Nothing needs action.</p>`;
  }
  const [title, help] = query
    ? ['No matching alerts', 'Try a different search or reset your filters.']
    : (messages[/** @type {keyof typeof messages} */ (filter)] ?? messages.All);
  return html`<${Empty} icon=${query ? 'search' : 'bell'} title=${title}>
    <p>${help}</p>
    ${
      (query || filter === 'Needs action' || filter === 'Info') &&
      html`<button type="button" onClick=${reset}>Reset filters</button>`
    }
  <//>`;
};
