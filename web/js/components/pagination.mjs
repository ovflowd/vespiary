import { useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { location, navigate } from '../lib/router.mjs';
import { Icon } from './icons.mjs';
import { Skeleton } from './skeleton.mjs';

const sizes = [25, 50, 100];

/**
 * @param {URLSearchParams} query - Applied filters
 * @param {string} [prefix] - Query key prefix
 */
export const readPage = (query, prefix = '') => {
  const size = Number(query.get(`${prefix}size`));
  const page = Number(query.get(`${prefix}page`));
  const limit = sizes.includes(size) ? size : 50;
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
  next.set(`${prefix}size`, String(size));
  return next;
};

/**
 * @param {{page:number,size:number,total:number,change:(page:number,size:number)=>void,loading?:boolean,label?:string}} props - Page state and navigation
 */
export const Pagination = ({
  page,
  size,
  total,
  change,
  loading,
  label = 'Pagination',
}) => {
  if (loading) {
    return html`<${Skeleton} />`;
  }
  const last = Math.max(1, Math.ceil(total / size));
  const start = Math.max(1, Math.min(page - 2, last - 4));
  const end = Math.min(start + 4, last);
  const offset = (page - 1) * size;
  /**
   * @param {number} target - Destination page
   * @param {string} [text] - Button label
   */
  const button = (target, text) =>
    html`<button
      type="button"
      class=${!text && target === page ? 'primary' : ''}
      disabled=${target < 1 || target > last || Boolean(text && target === page)}
      aria-current=${!text && target === page ? 'page' : undefined}
      aria-label=${text ?? `Page ${target}`}
      onClick=${() => change(target, size)}
    >
      ${text ? html`<${Icon} name=${text.toLowerCase()} />` : target}
    </button>`;
  return html`<nav class="pagination row small" aria-label=${label}>
    <span class="muted" role="status"
      >${total ? `Showing ${offset + 1}–${Math.min(total, offset + size)} of ${total}` : 'Showing 0 of 0'}</span
    >
    <label class="row muted"
      >Rows
      <select
        value=${size}
        onChange=${(/** @type {Event} */ event) => change(1, Number(/** @type {HTMLSelectElement} */ (event.currentTarget).value))}
      >
        ${sizes.map(n => html`<option value=${n}>${n}</option>`)}
      </select></label
    >
    <div class="page-buttons">
      ${button(1, 'First')}${button(page - 1, 'Previous')}
      <span class="page-count" aria-current="page"
        >Page ${page} of ${last}</span
      >
      <div class="page-numbers">
        ${start > 1 && button(1)}
        ${start > 2 && html`<span aria-hidden="true">…</span>`}
        ${Array.from({ length: end - start + 1 }, (_, i) => button(start + i))}
        ${end < last - 1 && html`<span aria-hidden="true">…</span>`}
        ${end < last && button(last)}
      </div>
      ${button(page + 1, 'Next')}${button(last, 'Last')}
    </div>
  </nav>`;
};

/**
 * @param {number|undefined} total - Matching rows
 * @param {string} [prefix] - Query key prefix
 */
export const usePagination = (total, prefix = '') => {
  const { path, query } = location.value;
  const { page, size } = readPage(query, prefix);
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
  const change = (target, limit, replace = false) =>
    navigate(`${path}?${pageQuery(query, target, limit, prefix)}`, { replace });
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
      total !== undefined && (total > 25 || size !== 50)
        ? html`<${Pagination}
            page=${current}
            size=${size}
            total=${total}
            change=${change}
            label=${prefix ? `${prefix} pagination` : 'Pagination'}
          />`
        : null,
  };
};

/**
 * @template T
 * @param {T[]} rows - Ordered records
 * @param {string} [prefix] - Query key prefix
 * @param {boolean} [loading] - Awaiting data
 */
export const useRecords = (rows, prefix = '', loading = false) => {
  const controls = usePagination(loading ? undefined : rows.length, prefix);
  return {
    ...controls,
    items: rows.slice(controls.offset, controls.offset + controls.size),
  };
};
