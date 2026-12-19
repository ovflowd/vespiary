import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Placeholder lines, cards in the page's grid, or rows inside a real tbody.
 * @param {{count?:number, columns?:number, grid?:string, detail?:boolean}} props - Shape and repetition
 * @returns {Markup} Placeholder content
 */
export const Skeleton = ({ count = 4, columns, grid, detail }) => {
  const slots = Array.from({ length: count });
  if (columns) {
    return html`${slots.map(
      () =>
        html`<tr class="sk-row" aria-hidden="true">
          ${Array.from({ length: columns }, (_, index) => html`<td><span class="sk-line"></span>${detail && index === 1 ? html`<span class="sk-line"></span>` : null}</td>`)}
        </tr>`
    )}`;
  }
  if (grid) {
    return html`<div class=${grid} role="status">
      <span class="sr-only">Loading</span
      >${slots.map(() => html`<div class="card stack" aria-hidden="true"><${Skeleton} /></div>`)}
    </div>`;
  }
  return html`${slots.map(() => html`<span aria-hidden="true" class="sk-line"></span>`)}`;
};
