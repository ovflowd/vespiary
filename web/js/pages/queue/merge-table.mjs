import { useRef } from 'preact/hooks';

import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { html } from '../../lib/html.mjs';
import { newestFirst, retirements } from '../../lib/merge-reasons.mjs';
import { revealNextFrame } from '../../lib/page-focus.mjs';
import { checkJobOf, useKnownFailures } from '../../lib/project-checks.mjs';
import { location } from '../../lib/router.mjs';
import {
  pageCheckState,
  selectionCheckbox,
} from '../../lib/selection-checkbox.mjs';
import { toastError } from '../../lib/toast.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { bulkActions, removable, rowActions } from './merge-actions.mjs';
import {
  commitCell,
  retiredCell,
  statusCell,
  workCell,
} from './merge-cells.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';
import { focusGrip } from './merge-grip.mjs';
import { useLinkedPage, useRetirementAudit } from './merge-view.mjs';
import { useSelection } from './selection.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { Selection } from './selection.mjs' */
/** @import { RowProps, TableProps } from './types.d.ts' */

/** Picks or drops the editable entries of this page.
 * @param {{page:any[],selection:Selection}} props - Editable entries shown and the lane's selection
 * @returns {Markup} The checkbox and selection state for the current page
 */
function SelectPage({ page, selection }) {
  const picked = page.filter(e => selection.ids.has(e.id)).length;
  return selectionCheckbox({
    label: 'Select all entries on this page',
    disabled: !page.length,
    ...pageCheckState(page.length, picked),
    /**
     * Pick or clear the eligible entries on this page.
     * @param {MouseEvent & {currentTarget: HTMLInputElement}} event - Native change event
     * @returns {void} No value
     */
    onChange: event =>
      selection.pickAll(
        page.map(e => e.id),
        event.currentTarget.checked
      ),
  });
}

/**
 * @param {TableProps} props - One tab of a lane, all pages
 * @returns {Markup} The merge entry table with paging and selection
 */
export function MergeTable(props) {
  const { entries, history, lane, run, prefix, target } = props;
  const loading = Boolean(props.loading);
  const name = `${lane.name} → ${lane.base}`;
  const selection = useSelection([lane.key, history]);
  const drag = useRef('');
  const { items, anchor, footer } = useRecords(
    entries,
    prefix,
    loading,
    `Merge queue pages for ${name}`
  );
  useLinkedPage(entries, { target, prefix, loading });
  const known = useKnownFailures(lane.project, items.flatMap(checkJobOf));
  const eligible = entries.filter(removable);
  const selected = eligible.filter(e => selection.ids.has(e.id));
  // Order and moves span the pages.
  const waiting = entries.filter(e => e.state === 'waiting');
  const row = {
    ...props,
    selection,
    known,
    order: items.filter(removable).map(e => e.id),
    drag,
    move: mover(waiting, run),
    count: waiting.length,
    byId: new Map(lane.entries.map((/** @type {any} */ e) => [e.id, e])),
  };
  return html`${anchor}${!history && eligible.length > 0 && bulkActions(selected, { run, lane }, eligible, selection)}
    <${DataTable}
      card
      class="merge-table"
      caption=${`${history ? 'History' : 'Merge queue'} for ${name}`}
      busy=${loading}
      footer=${footer}
      columns=${[
        !history && selection.active
          ? {
              label: html`<${SelectPage}
                page=${items.filter(removable)}
                selection=${selection}
              />`,
              class: 'select-cell',
            }
          : null,
        'Work',
        { label: 'Status', class: 'merge-state' },
        { label: 'Commit', class: 'merge-commit' },
        ACTIONS_COLUMN,
      ]}
    >
      ${items.map(e => html`<${MergeRow} key=${e.id} ...${{ ...row, e, index: waiting.indexOf(e) }} />`)}
    <//>`;
}

/** Work that left the queue, with who and when from the audit log.
 * @param {TableProps} props - Retired entries
 * @returns {Markup} The retired entries with associated removal audit details
 */
export function RetiredTable(props) {
  const { entries, lane } = props;
  const audit = useRetirementAudit(entries);
  const records = retirements(audit.data ?? [], lane);
  return html`<${ErrorNotice}
      error=${audit.error}
      retry=${audit.reload}
      title="Could not load who removed work and when"
    />
    <${MergeTable}
      ...${props}
      history
      loading=${audit.loading}
      recorded=${Boolean(audit.data)}
      records=${records}
      entries=${newestFirst(entries, records)}
    />`;
}

/**
 * @param {RowProps} props - Work and ordering controls
 * @returns {Markup} One merge entry row with its cells and interaction handlers
 */
function MergeRow(props) {
  const { e, history, selection } = props;
  const active = ['rebasing', 'checking', 'landing', 'repairing'].includes(
    e.state
  );
  return html`<tr
    class=${active ? 'merge-active' : ''}
    data-row=${history ? undefined : e.id}
    ref=${focusEntry(e)}
    ...${moveHandlers(props)}
  >
    ${
      !history &&
      selection.active &&
      html`<td class="select-cell">
        ${
          removable(e) &&
          selectionCheckbox({
            label: `Select ${mergeEntryName(e)}`,
            checked: selection.ids.has(e.id),
            /**
             * Update selection for this queue entry.
             * @param {MouseEvent & {currentTarget: HTMLInputElement}} event - Native change event
             * @returns {void} No value
             */
            onChange: event =>
              selection.pick(
                e.id,
                event.currentTarget.checked,
                props.order,
                event.shiftKey
              ),
          })
        }
      </td>`
    }
    ${workCell(props)}
    ${history ? retiredCell(props) : statusCell({ ...props, active })}
    ${commitCell(props)} ${rowActions(props)}
  </tr>`;
}

/**
 * @param {any} e - Entry targeted by a job badge
 * @returns {(node: HTMLElement | null) => void} A ref callback that focuses a
 * linked entry when it mounts
 */
function focusEntry(e) {
  return (/** @type {HTMLElement|null} */ node) => {
    const query = location.value.query;
    if (
      node &&
      query.get('entry') === e.id &&
      query.get('base') === e.target &&
      !node.dataset.focused
    ) {
      node.dataset.focused = 'true';
      revealNextFrame(() => node, { block: 'center' });
    }
  };
}

/** @param {any[]} waiting - Reorderable entries
 * @param {TableProps['run']} run - Apply adjacent moves
 * @returns {(id: string, target: number) => Promise<void>} A function that
 * moves an entry to another waiting position
 */
function mover(waiting, run) {
  /** @param {string} id - Waiting job
   * @param {number} target - Index among waiting jobs */
  return async function move(id, target) {
    const from = waiting.findIndex(e => e.id === id);
    if (from < 0 || target < 0 || target >= waiting.length || from === target) {
      return;
    }
    try {
      await run(
        from < target ? 'down' : 'up',
        Array.from({ length: Math.abs(target - from) }, () => ({ id }))
      );
    } catch (error) {
      toastError(error);
    }
  };
}

/**
 * @param {RowProps} props - Waiting work and drop target
 * @returns {{
 * onDragOver: (event: DragEvent) => void;
 * onDrop: (event: DragEvent) => void;
 * onKeyDown: (event: KeyboardEvent) => Promise<void>
 * }} Drag and keyboard handlers for reordering the row
 */
function moveHandlers({ drag, index, move, e }) {
  const waiting = index >= 0;
  return {
    /** @param {DragEvent} event - Allow drops within this queue */
    onDragOver: event => {
      if (waiting && drag.current) {
        event.preventDefault();
      }
    },
    /** @param {DragEvent} event - Drop on a waiting position */
    onDrop: event => {
      if (waiting && drag.current) {
        event.preventDefault();
        move(drag.current, index);
        drag.current = '';
      }
    },
    /** @param {KeyboardEvent} event - An arrow on the handle, or with Alt anywhere in the row */
    onKeyDown: async event => {
      const target = /** @type {Element} */ (event.target);
      const handle = Boolean(target.closest('.merge-grip'));
      if (
        waiting &&
        (event.altKey || handle) &&
        ['ArrowUp', 'ArrowDown'].includes(event.key)
      ) {
        event.preventDefault();
        await move(e.id, index + (event.key === 'ArrowUp' ? -1 : 1));
        if (handle) {
          focusGrip(e.id);
        }
      }
    },
  };
}
