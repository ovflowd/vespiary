import { useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { location, navigate } from '../lib/router.mjs';
import { IconButton } from './buttons.mjs';
import { SkeletonText } from './skeleton.mjs';

const sizes = [10, 25, 50, 100];

const DEFAULT_SIZE = 50;

/**
 * A single page needs no pager, unless a larger page size is what hides the
 * other pages: the size selector then has to stay.
 *
 * @param {number} total - Matching rows
 * @param {number} size - Rows per page
 * @param {boolean} resized - Whether the user chose a page size
 */
const onePage = (total, size, resized) =>
  total <= size &&
  (resized ? !sizes.some(n => n < total) : total <= DEFAULT_SIZE);

/** @param {string} prefix - Distinguishes lists sharing a route */
const storageKey = prefix => {
  const { path, query } = location.value;
  const table = path.startsWith('/requests/') ? '/requests' : path;
  const tab = table === '/security' ? (query.get('tab') ?? 'sessions') : '';
  return `vespiary.rows.${table}.${tab}.${prefix}`;
};

/** @param {string} prefix - Query key prefix */
const savedSize = prefix => {
  try {
    return localStorage.getItem(storageKey(prefix));
  } catch {
    return null;
  }
};

/**
 * @param {URLSearchParams} query - Applied filters
 * @param {string} [prefix] - Query key prefix
 */
export const readPage = (query, prefix = '') => {
  // Older links used numeric size. The model catalogue uses named download sizes.
  const legacy = Number(query.get(`${prefix}size`));
  const size = Number(
    query.get(`${prefix}rows`) ??
      (sizes.includes(legacy) ? legacy : savedSize(prefix))
  );
  const page = Number(query.get(`${prefix}page`));
  const limit = sizes.includes(size) ? size : DEFAULT_SIZE;
  const current =
    Number.isInteger(page) && page > 0 && page <= 21474836 ? page : 1;
  return { page: current, size: limit, offset: (current - 1) * limit };
};

/**
 * @param {URLSearchParams} query - Applied filters
 * @param {number} page - Page number
 * @param {number} size - Rows per page
 * @param {string} [prefix] - Query key prefix
 */
export const pageQuery = (query, page, size, prefix = '') => {
  const next = new URLSearchParams(query);
  next.set(`${prefix}page`, String(page));
  if (sizes.includes(Number(next.get(`${prefix}size`)))) {
    next.delete(`${prefix}size`);
  }
  next.set(`${prefix}rows`, String(size));
  return next;
};

/**
 * Keep both endpoints and spend at most five slots on gaps and neighbours.
 * @param {number} page - Current page
 * @param {number} last - Number of pages
 */
export const pageRange = (page, last) => {
  if (last <= 7) {
    return Array.from({ length: last }, (_, i) => i + 1);
  }
  if (page <= 4) {
    return [1, 2, 3, 4, 5, '…', last];
  }
  if (page >= last - 3) {
    return [1, '…', last - 4, last - 3, last - 2, last - 1, last];
  }
  return [1, '…', page - 1, page, page + 1, '…', last];
};

/**
 * @param {string} key - Navigation key
 * @param {number} index - Focused button in the enabled, visible set
 * @param {number[]} pages - Indices of numbered buttons
 * @param {number} count - Enabled, visible buttons
 */
export const focusIndex = (key, index, pages, count) => {
  switch (key) {
    case 'Home':
      return pages[0] ?? 0;
    case 'End':
      return pages.at(-1) ?? count - 1;
    case 'ArrowLeft':
      return Math.max(0, index - 1);
    case 'ArrowRight':
      return Math.min(count - 1, index + 1);
    default:
      return undefined;
  }
};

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
 * @param {{page:number,size:number,total:number,change:(page:number,size:number)=>void,loading?:boolean,label?:string,resized?:boolean}} props - Page state and navigation
 */
export const Pagination = ({
  page,
  size,
  total,
  change,
  loading,
  label = 'Pagination',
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
   * @param {string} [name] - Accessible label */
  const button = (target, icon, name) =>
    pageButton({
      target,
      icon,
      name,
      page,
      last,
      /** Changes the page at the current page size. */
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
    <label
      ><span>Rows</span>
      <select aria-label="Rows per page" value=${size} onChange=${resize}>
        ${sizes.map(n => html`<option value=${n}>${n}</option>`)}
      </select></label
    >
  </nav>`;
};

/**
 * @param {number|undefined} total - Matching rows
 * @param {string} [prefix] - Query key prefix
 * @param {string} [label] - Accessible name of the pager
 */
export const usePagination = (
  total,
  prefix = '',
  label = prefix ? `${prefix} pagination` : 'Pagination'
) => {
  const { path, query } = location.value;
  const { page, size } = readPage(query, prefix);
  const resized = query.has(`${prefix}rows`);
  const current =
    total === undefined
      ? page
      : Math.min(page, Math.max(1, Math.ceil(total / size)));
  const top = useRef(/** @type {HTMLElement|null} */ (null));
  const previous = useRef([page, size]);
  /**
   * @param {number} target - Destination page
   * @param {number} limit - Rows per page
   * @param {boolean} [replace] - Correct an invalid page
   */
  const change = (target, limit, replace = false) => {
    if (limit !== size) {
      try {
        localStorage.setItem(storageKey(prefix), String(limit));
      } catch {
        // The URL still works when storage is disabled.
      }
    }
    navigate(`${path}?${pageQuery(query, target, limit, prefix)}`, { replace });
  };
  useLayoutEffect(() => {
    if (current !== page) {
      change(current, size, true);
    }
    if (previous.current[0] !== page || previous.current[1] !== size) {
      top.current?.focus({ preventScroll: true });
      top.current?.scrollIntoView({ block: 'start' });
      previous.current = [page, size];
    }
  }, [page, size, current]);
  return {
    offset: (current - 1) * size,
    size,
    anchor: html`<div ref=${top} tabindex="-1"></div>`,
    footer:
      total !== undefined && !onePage(total, size, resized)
        ? html`<${Pagination}
            resized=${resized}
            page=${current}
            size=${size}
            total=${total}
            change=${change}
            label=${label}
          />`
        : null,
  };
};

/**
 * @template T
 * @param {T[]} rows - Ordered records
 * @param {string} [prefix] - Query key prefix
 * @param {boolean} [loading] - Awaiting data
 * @param {string} [label] - Accessible name of the pager
 */
export const useRecords = (rows, prefix = '', loading = false, label) => {
  const controls = usePagination(
    loading ? undefined : rows.length,
    prefix,
    label
  );
  return {
    ...controls,
    items: rows.slice(controls.offset, controls.offset + controls.size),
  };
};
