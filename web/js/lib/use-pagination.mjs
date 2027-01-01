import { useLayoutEffect, useRef } from 'preact/hooks';

import { Pagination } from '../components/pagination/pagination.mjs';
import { html } from './html.mjs';
import { onePage, pageQuery, readPage, storageKey } from './pagination.mjs';
import { location, navigate } from './router.mjs';
import { writePreference } from './storage.mjs';

/**
 * @param {number|undefined} total - Matching rows
 * @param {string} [prefix] - Query key prefix
 * @param {string} [label] - Accessible name of the pager
 * @param {number | {fixed:number}} [preset] - Initial or fixed rows per page
 * @returns {{ offset: number; size: number; anchor: any; footer: any }} The page offset, page size, focus anchor, and pagination controls.
 */
export const usePagination = (
  total,
  prefix = '',
  label = prefix ? `${prefix} pagination` : 'Pagination',
  preset = undefined
) => {
  const { path, query } = location.value;
  const fixed = typeof preset === 'object';
  const settings = readPage(query, prefix, fixed ? undefined : preset);
  const page = settings.page;
  const size = fixed ? preset.fixed : settings.size;
  // A size saved over a table's own start keeps the selector that undoes it.
  const resized =
    !fixed &&
    (query.has(`${prefix}rows`) || (preset !== undefined && size !== preset));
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
      writePreference(storageKey(prefix), String(limit));
    }
    navigate(`${path}?${pageQuery(query, target, limit, prefix)}`, { replace });
  };
  useLayoutEffect(() => {
    if (current !== page) {
      change(current, size, true);
    }
    if (previous.current[0] !== page || previous.current[1] !== size) {
      // A filter or a header that changes what is listed keeps the focus.
      if (!document.activeElement?.closest('.filters, thead')) {
        top.current?.focus({ preventScroll: true });
        top.current?.scrollIntoView({ block: 'start' });
      }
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
            fixed=${fixed}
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
 * @returns {{ items: T[]; offset: number; size: number; anchor: any; footer: any }} The current slice of records and its pagination controls.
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
