import { useContext, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { InMenu } from '../lib/menu.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Compact buttons side by side, right-aligned: the actions of a table row or
 * of one item. With `overflow` they move into a menu of that name where
 * there is no room for them.
 *
 * @param {{ children: Markup, overflow?: string }} props - Buttons and optional menu name
 * @returns {Markup} The button row or its menu
 */
export const RowActions = ({ children, overflow }) => {
  const box = useRef(/** @type {HTMLDivElement | null} */ (null));
  const crowded = useCrowded(Boolean(overflow), box);
  return html`<div ref=${box} class="row-actions control-row" data-size="small">
    ${
      crowded
        ? html`<${Toggletip}
            label=${overflow}
            icon=${html`<${Icon} name="more" />`}
            closeOnSelect
            alignEnd
            >${children}<//
          >`
        : children
    }
  </div>`;
};

/** Narrowest page, in rem, that has room for a row of buttons in a table. */
const ROOMY_PAGE_REM = 66;

/**
 * Rows of one list, which change together so that they look alike.
 *
 * @typedef {object} Room
 * @property {(row: (crowded: boolean) => void) => void} join - Tells a row
 * now, and on every change, whether its buttons belong in a menu
 * @property {(row: (crowded: boolean) => void) => void} leave - Forgets a row
 */

/** @type {WeakMap<Element, Room>} */
const rooms = new WeakMap();

/**
 * Watches the room for the buttons of a list's rows. The page's column has to
 * be wide enough, not the window, of which the chat and the sidebar take a
 * part. How wide a table gets depends on its content, so it also has to fit
 * its box: once it did not, the buttons come back only at that width.
 *
 * @param {HTMLElement} page - The page's column
 * @param {HTMLElement | null} table - The table's scroll container
 * @returns {Room} The rows' way in and out
 */
const openRoom = (page, table) => {
  /** @type {Set<(crowded: boolean) => void>} */
  const rows = new Set();
  let needed = 0;
  let crowded = false;
  /** Measures both and tells every row. */
  const measure = () => {
    if (table && table.scrollWidth > table.clientWidth) {
      needed = table.scrollWidth;
    }
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    crowded =
      page.clientWidth < ROOMY_PAGE_REM * rem ||
      (table !== null && table.clientWidth < needed);
    for (const tell of rows) {
      tell(crowded);
    }
  };
  const observer = new ResizeObserver(measure);

  return {
    /** @param {(crowded: boolean) => void} row - A row that shows up */
    join: row => {
      rows.add(row);
      if (rows.size > 1) {
        row(crowded);
        return;
      }
      measure();
      for (const box of [page, table, table?.querySelector('table')]) {
        if (box) {
          observer.observe(box);
        }
      }
    },
    /** @param {(crowded: boolean) => void} row - A row that goes away */
    leave: row => {
      rows.delete(row);
      if (rows.size === 0) {
        observer.disconnect();
        rooms.delete(table ?? page);
      }
    },
  };
};

/**
 * Whether a row's buttons have too little room beside its other columns.
 *
 * @param {boolean} active - Whether the buttons may move at all
 * @param {{ current: HTMLElement | null }} box - The buttons
 * @returns {boolean} True when they belong in a menu
 */
const useCrowded = (active, box) => {
  const [crowded, setCrowded] = useState(false);
  useLayoutEffect(() => {
    if (!active || !box.current) {
      return undefined;
    }
    const page = /** @type {HTMLElement} */ (
      box.current.closest('.main') ?? document.body
    );
    const table = /** @type {HTMLElement | null} */ (
      box.current.closest('.page-scroll, .table-wrap')
    );
    const room = rooms.get(table ?? page) ?? openRoom(page, table);
    rooms.set(table ?? page, room);
    room.join(setCrowded);
    return () => room.leave(setCrowded);
  }, [active]);
  return active && crowded;
};

/**
 * An action with a short hint, optionally shown beside the icon. In a menu
 * its words show always, `text` where the hint says more than its name.
 * @param {{label:string, icon:string, title:string, text?:string, labelled?:boolean, primary?:boolean, opensDialog?:boolean, danger?:boolean, denied?:string|null, onClick:()=>unknown}} props - Action and presentation
 * @returns {Markup} The button
 */
export const RowAction = ({
  label,
  icon,
  title,
  text = title,
  labelled,
  primary,
  opensDialog,
  danger,
  denied,
  onClick,
}) => {
  const words = useContext(InMenu) || labelled;
  return html`<${ActionButton}
    class=${classes('small', !words && 'icon', primary && 'primary', !words && !primary && 'ghost', danger && 'destructive', danger && words && 'danger')}
    opensDialog=${opensDialog}
    label=${label}
    title=${title}
    denied=${denied}
    onClick=${onClick}
    ><${Icon} name=${icon} />${words ? text : null}<//
  >`;
};

/**
 * The last cell of a table row, holding its actions (see ACTIONS_COLUMN). The
 * cell shrinks to its buttons and never wraps them, so every row keeps one
 * height; the buttons sit in an inner box because a flex cell stops being a
 * table cell.
 *
 * @param {{ children: Markup, label?: string }} props - The buttons
 * @returns {Markup} The table cell
 */
export const ActionsCell = ({ children, label }) =>
  html`<td class="actions-cell" data-label=${label}>
    <div class="row-actions control-row" data-size="small">${children}</div>
  </td>`;
