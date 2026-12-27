import { classes, html } from '../../lib/html.mjs';
import { PagingFooter } from '../paging.mjs';
import {
  LoadingStatus,
  SkeletonCard,
  SkeletonRow,
  crossfade,
} from '../skeleton.mjs';

/** @import { Paging } from '../paging.mjs' */
/** @import { Column, Markup } from '../../types.d.ts' */

/**
 * One column header of a data table.
 *
 * @param {{ column: Column }} props - The column
 * @returns {Markup} The header cell
 */
const ColumnHeader = ({ column }) => {
  if (typeof column === 'string') {
    return html`<th scope="col">${column}</th>`;
  }

  const label = column.hidden
    ? html`<span class="sr-only">${column.label}</span>`
    : column.label;

  return html`<th scope="col" aria-sort=${column.sort} class=${column.class}>
    ${label}
  </th>`;
};

/** The header of a table's last column, which holds row actions. */
export const ACTIONS_COLUMN = { label: 'Actions', hidden: true };

/** The table column reserved for row selection controls. */
export const SELECT_COLUMN = {
  label: 'Select',
  hidden: true,
  class: 'select-cell',
};

/**
 * @param {Markup} caption - The table's accessible name
 * @returns {string} A spoken status even for rich captions
 */
const tableStatus = caption =>
  typeof caption === 'string' ? `Loading ${caption}` : 'Loading table';

/**
 * The table element of a DataTable: caption, headers and rows, with a
 * placeholder row while it loads or more rows follow.
 *
 * @param
 * {{ caption: Markup, columns: (Column | null)[], busy?: boolean, more?: boolean, paging?: boolean, detail?: boolean, children: Markup }}
 * props - Caption, column headers, loading and paging state, and the rows
 * @returns {Markup} The table
 */
const TableContent = ({
  caption,
  columns,
  busy,
  more,
  paging,
  detail,
  children,
}) =>
  html`<table aria-busy=${busy || paging}>
    <caption class="sr-only">
      ${caption}
    </caption>
    <thead>
      <tr>
        ${columns.map(column => (column ? html`<${ColumnHeader} column=${column} />` : null))}
      </tr>
    </thead>
    <tbody key=${busy ? 'loading' : 'rows'} ref=${busy ? crossfade : null}>
      ${!busy && children}
      ${busy || more ? html`<${SkeletonRow} columns=${columns.filter(Boolean).length} detail=${detail} />` : null}
    </tbody>
  </table>`;

/**
 * Lets the keyboard scroll a table that is wider than its box and has nothing
 * else to focus. A ref callback, so the table needs no hooks.
 *
 * @param {HTMLElement} box - The scroll container
 * @returns {() => void} Stops watching it
 */
const scrollable = box => {
  /** Makes the box a stop of its own only while it is the only way. */
  const sync = () => {
    const scrolls = box.scrollWidth > box.clientWidth;
    const reached = box.querySelector('a[href], button, input, select');
    if (scrolls && !reached) {
      box.tabIndex = 0;
    } else {
      box.removeAttribute('tabindex');
    }
  };
  const observer = new ResizeObserver(sync);
  observer.observe(box);
  for (const table of box.querySelectorAll('table')) {
    observer.observe(table);
  }
  sync();

  return () => observer.disconnect();
};

/**
 * A data table with an accessible caption, inside a scroll container.
 *
 * @param
 * {{ footer?: Markup, caption: Markup, columns: (Column | null)[], busy?: boolean, paging?: Paging | null, detail?: boolean, card?: boolean, class?: string, children: Markup }}
 * props - Caption, column headers (null ones are skipped), `card` to sit in a
 * card of its own edge to edge, the wrapper's classes, and the rows
 * @returns {Markup} The table
 */
export const DataTable = ({
  caption,
  footer,
  columns,
  card,
  class: wrapper = 'table-wrap',
  busy,
  paging,
  detail,
  children,
}) => {
  const busyLabel = tableStatus(caption);
  const width = columns.filter(Boolean).length;
  if (busy && card) {
    return html`<${SkeletonCard}
      shape="table"
      columns=${width}
      detail=${detail}
      label=${busyLabel}
    />`;
  }
  const content = html`<${TableContent}
    caption=${caption}
    columns=${columns}
    busy=${busy}
    more=${Boolean(paging?.next)}
    paging=${paging?.busy}
    detail=${detail}
    >${children}<//
  >`;
  const frame = card
    ? classes('card flush table-wrap', wrapper !== 'table-wrap' && wrapper)
    : wrapper;
  const table = html`<div ref=${scrollable} class=${frame}>
    ${busy ? html`<${LoadingStatus} label=${busyLabel} />` : null}
    ${footer ? html`<div class="page-scroll">${content}</div>` : content}
    ${footer}
  </div>`;
  return paging
    ? html`${table}<${PagingFooter} table paging=${paging} />`
    : table;
};
