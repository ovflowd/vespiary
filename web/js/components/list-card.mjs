import { html } from '../lib/html.mjs';
/** @import { Markup } from '../types.d.ts' */

/**
 * Separate a related list from the facts above it.
 * @param {{title:string, count:number, actions?:Markup, children:Markup}} props - Heading and list
 * @returns {Markup} Inset panel
 */
export const ListCard = ({ title, count, actions, children }) =>
  html` <div class="list-card">
    <div class="row control-row" data-size="small">
      <h3>${title} · ${count}</h3>
      ${actions}
    </div>
    ${children}
  </div>`;
