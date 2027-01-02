import { useRef } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import {
  focusIndex,
  onePage,
  pageRange,
  sizes,
} from '../../lib/pagination.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { SkeletonText } from '../skeleton.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @param {KeyboardEvent} event - Navigate visible controls without changing the page */
const moveFocus = event => {
  const group = /** @type {HTMLElement} */ (event.currentTarget);
  const buttons = Array.from(group.querySelectorAll('button')).filter(
    button => !button.disabled && button.offsetWidth
  );
  const index = buttons.findIndex(button => button === event.target);
  const pages = buttons.flatMap((button, i) =>
    button.hasAttribute('data-page') ? [i] : []
  );
  const target = focusIndex(event.key, index, pages, buttons.length);
  if (target !== undefined) {
    event.preventDefault();
    buttons[target]?.focus();
  }
};

/**
 * A numbered page or a directional control in the same button group.
 * @param {{target:number,page:number,last:number,icon?:string,name?:string,onClick:()=>void}} props - Destination, navigation state and action
 * @returns {Markup} Markup for the icon button.
 */
const pageButton = ({ target, page, last, icon, name, onClick }) => {
  if (icon && name) {
    const disabled = target < 1 || target > last || target === page;
    return html`<${IconButton}
      bordered
      label=${name}
      disabled=${disabled}
      aria-disabled=${disabled}
      onClick=${onClick}
      >${icon}<//
    >`;
  }
  const current = target === page;
  return html`<button
    type="button"
    class=${current ? 'primary' : ''}
    data-page=${target}
    aria-disabled=${false}
    aria-current=${current ? 'page' : undefined}
    aria-label=${`Page ${target}`}
    onClick=${onClick}
  >
    ${target}
  </button>`;
};

/**
 * @param {number} size - Current rows per page
 * @param {(event: Event) => void} resize - Start again at the selected size
 * @returns {Markup} Page size selector for adjustable lists
 */
const sizeSelector = (size, resize) =>
  html`<label
    ><span>Rows</span>
    <select aria-label="Rows per page" value=${size} onChange=${resize}>
      ${sizes.map(n => html`<option value=${n}>${n}</option>`)}
    </select></label
  >`;

/**
 * @param {{page:number,size:number,total:number,change:(page:number,size:number)=>void,loading?:boolean,label?:string,fixed?:boolean,resized?:boolean}} props - Page state and navigation
 * @returns {Markup} Markup for “Rows per page”, or no content when hidden.
 */
export const Pagination = ({
  page,
  size,
  total,
  change,
  loading,
  label = 'Pagination',
  fixed = false,
  resized = false,
}) => {
  const changedSize = useRef(false);
  if (loading) {
    return html`<div class="pagination">
      <${SkeletonText} count=${1} label=${`Loading ${label}`} />
    </div>`;
  }
  const last = Math.max(1, Math.ceil(total / size));
  if (onePage(total, size, resized || changedSize.current)) {
    return null;
  }
  const offset = (page - 1) * size;
  /** @param {number} target - Destination page
   * @param {string} [icon] - Direction
   * @param {string} [name] - Accessible label
   * @returns {Markup} Markup for the button.
   */
  const button = (target, icon, name) =>
    pageButton({
      target,
      icon,
      name,
      page,
      last,
      /**
       * Changes the page at the current page size.
       * @returns {void} No return value.
       */
      onClick: () => change(target, size),
    });
  /** @param {Event} event - Rows per page selection */
  const resize = event => {
    changedSize.current = true;
    const select = /** @type {HTMLSelectElement} */ (event.currentTarget);
    change(1, Number(select.value));
  };
  return html`<nav
    class="pagination control-row"
    data-size="small"
    aria-label=${label}
  >
    <span class="page-count" role="status" aria-live="polite"
      >${total ? `${offset + 1}–${Math.min(total, offset + size)} of ${total}` : '0 of 0'}</span
    >
    ${
      last > 1 &&
      html`<div class="page-buttons" onKeyDown=${moveFocus}>
        ${button(1, '«', 'First')}${button(page - 1, '‹', 'Previous')}
        ${pageRange(page, last).map(n => (typeof n === 'number' ? button(n) : html`<span aria-hidden="true">…</span>`))}
        <span class="page-position">${page} / ${last}</span>
        ${button(page + 1, '›', 'Next')}${button(last, '»', 'Last')}
      </div>`
    }
    ${!fixed && sizeSelector(size, resize)}
  </nav>`;
};
