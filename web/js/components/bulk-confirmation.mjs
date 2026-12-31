import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { FormActions } from './fields/form-actions.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { BulkItem, BulkReview } from './bulk-confirmation.d.ts' */

/**
 * @param {number} count - Affected items
 * @param {string} noun - Singular item name
 * @param {string} [plural] - Irregular plural
 * @returns {string} Item name with a count when there is more than one
 */
export const bulkQuantity = (count, noun, plural = `${noun}s`) =>
  count === 1 ? noun : `${count.toLocaleString('en-US')} ${plural}`;

/** @typedef {BulkReview & {title:string,confirmLabel:string,scope?:Markup,children?:Markup,danger?:boolean,role?:'alertdialog',busy?:boolean,disabled?:boolean,error?:string,dismissLabel?:string,close:()=>void,submit:(event:SubmitEvent)=>void}} BulkConfirmationProps */

/**
 * @param {{items?:BulkItem[],count?:number,heading?:string}} props - Items in the reviewed scope
 * @returns {Markup} Count and affected items
 */
export function BulkTargets({
  items,
  count = items?.length ?? 0,
  heading = 'Affected items',
}) {
  const listId = usePrefixedId('bulk-items');
  return html`<section aria-labelledby=${listId} class="bulk-targets">
    <h3 id=${listId} aria-live="polite" aria-atomic="true">
      ${`${heading} `}<span>${count.toLocaleString('en-US')}</span>
    </h3>
    ${
      items?.length
        ? html`<ul role="list" aria-labelledby=${listId} tabindex="0">
            ${items.map(item => html`<li>${item.control ? html`<label class="check">${item.control}<strong>${item.title}</strong></label>` : html`<strong>${item.title}</strong>`}${item.detail && html`<div>${item.detail}</div>`}</li>`)}
          </ul>`
        : null
    }
    ${items && items.length < count && html`<p class="bulk-note">Showing ${items.length.toLocaleString('en-US')} of ${count.toLocaleString('en-US')} items.</p>`}
  </section>`;
}

/**
 * @param {Pick<BulkConfirmationProps,'confirmLabel'|'disabled'|'danger'> & {cancel:Markup}} props - Confirmation controls
 * @returns {Markup} Footer buttons
 */
export function BulkFooter({ cancel, confirmLabel, disabled, danger }) {
  return html`<${FormActions}>
    ${cancel}
    <button
      type="submit"
      class=${danger ? 'danger solid' : 'primary'}
      disabled=${disabled}
    >
      ${confirmLabel}
    </button>
  <//>`;
}
