import { sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Badge } from './ui/badge.mjs';
import { VerifiedMark } from './verified-mark.mjs';

/** @import {Listing} from '../lib/marketplace.mjs' */
/** @import {Markup} from '../types.d.ts' */

/**
 * Preserve browse state across detail links and browser history.
 * @param {string} path - Destination
 * @param {URLSearchParams} query - Filters
 * @returns {string} Dashboard link
 */
export const catalogueHref = (path, query) =>
  href(query.size ? `${path}?${query}` : path);

/**
 * @param {{item:Listing}} props - Listing
 * @returns {Markup} Category and capability badges
 */
export const Tags = ({ item }) =>
  html`<span class="market-tags"
    >${item.tags.map(tag => html`<${Badge} plain=${true}>${sentenceCase(tag)}<//>`)}</span
  >`;

/**
 * @param {{item:Listing,path:string,query:URLSearchParams}} props - Entry
 * @returns {Markup} Markup for the integration icon.
 */
const ResultCard = ({ item, path, query }) =>
  html`<a
    class="market-entry"
    href=${item.destination ? href(item.destination) : catalogueHref(`${item.path ?? path}/${encodeURIComponent(item.id)}`, query)}
  >
    <${IntegrationIcon} kind=${item.icon} group=${item.category} />
    <span class="market-copy"
      ><span class="market-name"
        ><strong>${item.name} <${VerifiedMark} item=${item} inLink /></strong
        >${item.badge && html`<${Badge} tone="warn">${item.badge}<//>`}</span
      >${item.description && html`<span class="muted small">${item.description}</span>`}${item.lines?.map(line => html`<span class="muted small">${line}</span>`)}${item.tags.length > 0 && html`<${Tags} item=${item} />`}</span
    >
    ${item.meta && html`<span class="small muted market-meta">${item.meta}</span>`}</a
  >`;

/**
 * @param {{items:Listing[],path:string,query:URLSearchParams}} props - Visible entries
 * @returns {Markup} Browsable cards
 */
export const Results = ({ items, path, query }) => {
  const params = new URLSearchParams(query);
  if (path === '/integrations/marketplace') {
    params.set('from', 'marketplace');
  }
  return html`<div class="market-list">
    ${items.map(
      item =>
        html`<${ResultCard}
          key=${JSON.stringify([item.path ?? item.destination, item.id, item.category, item.icon])}
          item=${item}
          path=${path}
          query=${params}
        />`
    )}
  </div>`;
};
