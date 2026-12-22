import { html } from '../lib/html.mjs';

/**
 * The selected count of a page, its actions and a way to clear it, shown
 * only while something is selected.
 *
 * @param {{count:number,clear:()=>void,children:import('../types.d.ts').Markup}} props - Current page selection and applicable actions
 * @returns {import('../types.d.ts').Markup} The bar, or nothing
 */
export const SelectionBar = ({ count, clear, children }) =>
  count
    ? html`<div
        class="row merge-toolbar control-row"
        data-size="small"
        role="group"
        aria-label="Bulk actions"
      >
        <span role="status">${count} selected</span>${children}
        <button class="small ghost" type="button" onClick=${clear}>
          Clear selection
        </button>
      </div>`
    : null;
