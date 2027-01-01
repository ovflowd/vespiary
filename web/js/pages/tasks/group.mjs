import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{label:string,total:number,folded?:boolean,children:Markup,onToggle?:(open:boolean)=>void}} props - A table group
 * @returns {Markup} Its heading and rows
 */
export const TaskGroup = ({ label, total, folded, children, onToggle }) =>
  html`<details
    class="task-group"
    open=${!folded}
    onToggle=${(/** @type {Event} */ event) => onToggle?.(/** @type {HTMLDetailsElement} */ (event.currentTarget).open)}
  >
    <summary>${label} <span class="count calm">${total}</span></summary>
    ${children}
  </details>`;
