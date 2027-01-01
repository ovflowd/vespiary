import { useState } from 'preact/hooks';

import { plural } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { visibleName } from '../lib/visible-text.mjs';
import { Icon } from './icons.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { TreeNode, TreeRow } from '../lib/file-tree.mjs' */

/** Rows a tree shows in each batch. */
const TREE_ROW_LIMIT = 500;

/** What each status shows: a letter, a tone and a word. */
const STATUSES =
  /** @type {Record<string, { letter: string, tone: Tone, word: string }>} */ ({
    add: { letter: 'A', tone: 'ok', word: 'added' },
    modify: { letter: 'M', tone: 'info', word: 'changed' },
    delete: { letter: 'D', tone: 'danger', word: 'deleted' },
    rename: { letter: 'R', tone: 'warn', word: 'moved' },
  });

/**
 * A file's status as a letter in its tone, the word for a screen reader.
 *
 * @param {{ status: string }} props - The status
 * @returns {Markup} The marker
 */
export const StatusMark = ({ status }) => {
  const shown = STATUSES[status] ?? {
    letter: '?',
    tone: 'neutral',
    word: status,
  };

  return html`<span class=${classes('status-mark', shown.tone)}
    ><span aria-hidden="true">${shown.letter}</span
    ><span class="sr-only">${shown.word}</span></span
  >`;
};

/**
 * Lines added and removed, each left out at 0.
 *
 * @param {{ additions: number, deletions: number }} props - The counts
 * @returns {Markup} The counts
 */
const LineCounts = ({ additions, deletions }) =>
  additions === 0 && deletions === 0
    ? null
    : html`<span class="line-counts">
        ${
          additions > 0
            ? html`<span class="added"
                ><span aria-hidden="true">+${additions}</span
                ><span class="sr-only"
                  >${plural(additions, 'line')} added</span
                ></span
              >`
            : null
        }
        ${
          deletions > 0
            ? html`<span class="removed"
                ><span aria-hidden="true">−${deletions}</span
                ><span class="sr-only"
                  >${plural(deletions, 'line')} removed</span
                ></span
              >`
            : null
        }
      </span>`;

/**
 * The row an arrow, Home or End key moves to, or null when it moves nowhere.
 * Right on an open folder goes to its first row, Left to the parent folder.
 *
 * @param {string} key - The key pressed
 * @param {TreeRow[]} rows - The rows shown
 * @param {number} index - The focused row
 * @returns {number | null} The row's index
 */
const moveFor = (key, rows, index) => {
  const row = rows[index];
  const last = rows.length - 1;

  if (
    key === 'ArrowDown' ||
    (key === 'ArrowRight' && row?.node.kind === 'dir')
  ) {
    return Math.min(index + 1, last);
  }

  if (key === 'ArrowUp') {
    return Math.max(index - 1, 0);
  }

  if (key === 'Home' || key === 'End') {
    return key === 'Home' ? 0 : last;
  }

  if (key === 'ArrowLeft') {
    const parent = rows.findIndex(item => item.node.path === row?.parent);

    return parent === -1 ? null : parent;
  }

  return null;
};

/**
 * Whether a key opens or closes a folder: Right on a closed one, Left on an
 * open one.
 *
 * @param {string} key - The key pressed
 * @param {TreeNode} node - The focused row's node
 * @param {Set<string>} closed - The closed folders
 * @returns {boolean} True when it does
 */
const foldsOn = (key, node, closed) =>
  node.kind === 'dir' &&
  (key === 'ArrowRight'
    ? closed.has(node.path)
    : key === 'ArrowLeft' && !closed.has(node.path));

/**
 * The keys of a tree view, on the row that has focus: Enter or Space
 * activates it, Right opens a closed folder and Left closes an open one, any
 * other arrow, Home or End moves focus at once, so keys pressed in a burst
 * each start from where the last one left.
 *
 * @param
 * {{ rows: TreeRow[], closed: Set<string>, activate: (node: TreeNode) => void, onToggle: (path: string) => void }}
 * tree - The rows, the closed folders, and what activates or folds one
 * @returns {(event: KeyboardEvent) => void} The key handler
 */
const treeKeys =
  ({ rows, closed, activate, onToggle }) =>
  event => {
    const item = /** @type {HTMLElement} */ (event.target).closest(
      '[role="treeitem"]'
    );
    const index = rows.findIndex(
      row =>
        row.node.path === /** @type {HTMLElement | null} */ (item)?.dataset.path
    );
    const node = rows[index]?.node;

    if (!node || !item) {
      return;
    }

    const folds = foldsOn(event.key, node, closed);
    const next = moveFor(event.key, rows, index);

    if (event.key === 'Enter' || event.key === ' ') {
      activate(node);
    } else if (folds) {
      onToggle(node.path);
    } else if (next === null) {
      return;
    } else {
      /** @type {HTMLElement | null} */ (
        item.parentElement?.children[next] ?? null
      )?.focus();
    }

    event.preventDefault();
  };

/**
 * One row of the tree: a folder with its chevron and file count, or a file
 * with its status, or an icon when nothing changed, each with its line counts.
 *
 * @param
 * {{ row: TreeRow, open: boolean, selected: boolean, focusable: boolean, onClick: () => void, onFocus: () => void }}
 * props - The row, whether its folder is open, whether its file is shown,
 * whether it takes focus, and what a click and focus do
 * @returns {Markup} The row
 */
const TreeItem = ({ row, open, selected, focusable, onClick, onFocus }) => {
  const { node } = row;
  const dir = node.kind === 'dir';

  return html`<${Tooltip}
    content=${node.path === node.name ? undefined : visibleName(node.path.slice(0, -node.name.length))}
    toggleOnClick=${false}
    ><li
      role="treeitem"
      data-path=${node.path}
      aria-level=${row.level}
      aria-setsize=${row.size}
      aria-posinset=${row.position}
      aria-expanded=${dir ? String(open) : undefined}
      aria-selected=${dir ? undefined : String(selected)}
      tabindex=${focusable ? 0 : -1}
      class=${classes('tree-row', selected && 'selected')}
      onClick=${onClick}
      onFocus=${onFocus}
    >
      ${Array.from(
        { length: row.level - 1 },
        () => html`<span class="tree-indent" aria-hidden="true"></span>`
      )}
      ${
        node.file?.status
          ? html`<${StatusMark} status=${node.file.status} />`
          : html`<${Icon} name=${dir ? 'down' : 'file'} />`
      }
      <span class="tree-name">${visibleName(node.name)}</span>
      ${dir ? html`<span class="muted small">${node.files}</span>` : null}
      <${LineCounts}
        additions=${node.additions}
        deletions=${node.deletions}
      /></li
  ><//>`;
};

/** No folder closed. */
const ALL_OPEN = /** @type {Set<string>} */ (new Set());

/**
 * Folders open by default: the set of those closed, and what flips one.
 * The tree and each filter's results keep sets of their own; a new filter
 * starts with every folder open.
 *
 * @param {string} filter - The filter, empty for the whole tree
 * @returns {[Set<string>, (path: string) => void]} The closed folders and
 * the toggle
 */
export const useClosedFolders = filter => {
  const [all, setAll] = useState(ALL_OPEN);
  const [found, setFound] = useState({ filter: '', closed: ALL_OPEN });
  let closed = all;

  if (filter) {
    closed = found.filter === filter ? found.closed : ALL_OPEN;
  }

  /** @param {string} path - A folder to open or close */
  const toggle = path => {
    const next = new Set(closed);

    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
    }

    if (filter) {
      setFound({ filter, closed: next });
    } else {
      setAll(next);
    }
  };

  return [closed, toggle];
};

/**
 * Files as a tree view: folders that open and close, each file with its
 * status and line counts. One row takes focus at a time, as the ARIA tree
 * view pattern has it: the one last focused, else the file shown, else the
 * first. A long tree renders in batches.
 *
 * @param
 * {{ rows: TreeRow[], closed: Set<string>, onToggle: (path: string) => void, selected: string | null, onSelect: (path: string) => void, label: string }}
 * props - The rows shown, the closed folders, what opens or closes one, the
 * file shown, what shows one, and the tree's name
 * @returns {Markup} The tree
 */
export const TreeView = ({
  rows,
  closed,
  onToggle,
  selected,
  onSelect,
  label,
}) => {
  const [active, setActive] = useState(/** @type {string | null} */ (null));
  const { items: shown, paging } = useWindowedList(rows, label, TREE_ROW_LIMIT);
  /**
   * @param {string | null} path - A row's path
   * @returns {boolean} Whether the check passes for a row's path.
   */
  const visible = path => shown.some(row => row.node.path === path);
  /** @type {string | null} */
  let focusable = shown[0]?.node.path ?? null;

  if (visible(active)) {
    focusable = active;
  } else if (visible(selected)) {
    focusable = selected;
  }

  /** @param {TreeNode} node - The row's node, a folder to fold or a file */
  const activate = node => {
    setActive(node.path);

    if (node.kind === 'dir') {
      onToggle(node.path);
    } else {
      onSelect(node.path);
    }
  };

  return html`<ul
      class="file-tree"
      role="tree"
      aria-label=${label}
      onKeyDown=${treeKeys({ rows: shown, closed, activate, onToggle })}
    >
      ${shown.map(
        row =>
          html`<${TreeItem}
            key=${row.node.path}
            row=${row}
            open=${!closed.has(row.node.path)}
            selected=${row.node.path === selected}
            focusable=${row.node.path === focusable}
            onClick=${() => activate(row.node)}
            onFocus=${() => setActive(row.node.path)}
          />`
      )}
    </ul>
    ${paging ? html`<${PagingFooter} paging=${paging} />` : null}`;
};
