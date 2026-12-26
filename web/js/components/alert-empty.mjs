import { html } from '../lib/html.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @param {string} filter - Selected chip
 * @param {string} query - Search text
 * @param {(() => void) | undefined} reset - Reset on the full alerts page
 * @returns {Markup} Markup for the filtered empty.
 */
export const emptyAlerts = (filter, query, reset) => {
  const title = 'No matching alerts';
  if (reset && (query || !['All', 'History'].includes(filter))) {
    return html`<${FilteredEmpty} title=${title} onReset=${reset} />`;
  }
  return html`<p class=${reset ? 'muted' : 'muted small'}>
    ${
      {
        All: 'No alerts.',
        'Needs action': 'Nothing needs action.',
        History: 'No past alerts.',
      }[filter] ?? title
    }
  </p>`;
};
