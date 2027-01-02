import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{label:string,total:number,folded?:boolean,drop?:Record<string,(event:DragEvent)=>void>,children:Markup,onToggle?:(open:boolean)=>void}} props - A table group
 * @returns {Markup} Its heading and rows
 */
export const TaskGroup = ({ label, total, folded, drop, children, onToggle }) =>
  html`<details
    class="task-group"
    ...${drop}
    open=${!folded}
    onToggle=${(/** @type {Event} */ event) => onToggle?.(/** @type {HTMLDetailsElement} */ (event.currentTarget).open)}
  >
    <summary>${label} <span class="count calm">${total}</span></summary>
    ${children}
  </details>`;
