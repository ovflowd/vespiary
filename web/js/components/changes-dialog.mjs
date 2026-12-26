import { useMemo, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { buildTree, treeFiles, treeRows } from '../lib/file-tree.mjs';
import { plural, sentenceCase } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ChangeList } from './change-list.mjs';
import { Modal } from './dialog.mjs';
import { DiffView } from './diff-view.mjs';
import { Disclosure } from './disclosure.mjs';
import { SearchField } from './fields/search-field.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { TreeView, useClosedFolders } from './tree-view.mjs';
import { Badge } from './ui/badge.mjs';
import { Empty } from './ui/empty.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { TreeFile, TreeNode } from '../lib/file-tree.mjs' */

/**
 * @typedef {object} ChangesLoader
 * @property {(write: string, signal: AbortSignal) => Promise<{ files: TreeFile[], skipped: { path: string, reason: string }[] }>}
 * files - A write's files and the paths it leaves out
 * @property {(write: string, path: string, signal: AbortSignal) => Promise<any>}
 * diff - The diff of one of its files
 */

/** The dashboard's API, which the dialog loads from outside stories. */
const API_LOADER = /** @type {ChangesLoader} */ ({
  /**
   * @param {string} write - The write's id
   * @param {AbortSignal} signal - Cancels the request
   * @returns {Promise<any>} Its files
   */
  files: (write, signal) =>
    api.get(`/sources/writes/${encodeURIComponent(write)}/files`, { signal }),
  /**
   * @param {string} write - The write's id
   * @param {string} path - One of its files
   * @param {AbortSignal} signal - Cancels the request
   * @returns {Promise<any>} The file's diff
   */
  diff: (write, path, signal) =>
    api.get(
      `/sources/writes/${encodeURIComponent(write)}/diff?path=${encodeURIComponent(path)}`,
      { signal }
    ),
});

/**
 * A count in a badge, its sign for the eye and its words for a screen
 * reader.
 *
 * @param {{ tone: Tone, sign: string, count: number, word: string }} props
 * The tone, the sign, the count and what it counts
 * @returns {Markup} The badge, or nothing at 0
 */
const CountBadge = ({ tone, sign, count, word }) =>
  count === 0
    ? null
    : html`<span class=${classes('badge', 'plain', tone)}
        ><span aria-hidden="true">${sign}${count}</span
        ><span class="sr-only">${count} ${word}</span></span
      >`;

/**
 * How many files a write changes, how many it adds, changes and deletes,
 * and how many it leaves out, as small badges.
 *
 * @param {{ changes: { action: string }[], skipped?: unknown[] }} props - The
 * write's changes and the paths it leaves out
 * @returns {Markup} The summary
 */
export const ChangeCounts = ({ changes, skipped = [] }) => {
  /**
   * @param {string} action - A change's action
   * @returns {number} How many changes have it
   */
  const count = action =>
    changes.filter(change => change.action === action).length;

  return html`<span class="change-counts">
    ${changes.length > 0 ? html`<span>${plural(changes.length, 'file')}</span>` : null}
    <${CountBadge} tone="ok" sign="+" count=${count('add')} word="to add" />
    <${CountBadge}
      tone="info"
      sign="~"
      count=${count('modify')}
      word="to change"
    />
    <${CountBadge}
      tone="danger"
      sign="−"
      count=${count('delete')}
      word="to delete"
    />
    ${
      skipped.length > 0
        ? html`<${Badge} plain tone="warn">
            ${plural(skipped.length, 'file')} not written<//
          >`
        : null
    }
  </span>`;
};

/**
 * The file pane: a filter, the tree and what is not written. On a phone it
 * sits above the diff and folds away.
 *
 * @param
 * {{ label: string, root: TreeNode, skipped: { path: string, reason: string }[], selected: string | null, onSelect: (path: string) => void }}
 * props - The tree's name, the tree, the paths a write leaves out, the file
 * shown and what shows one
 * @returns {Markup} The pane
 */
const FilesPane = ({ label, root, skipped, selected, onSelect }) => {
  const [filter, setFilter] = useState('');
  const [closed, toggle] = useClosedFolders(filter.trim());
  const rows = useMemo(
    () => treeRows(root, { closed, filter }),
    [root, closed, filter]
  );

  return html`<${Disclosure}
    class="changes-files"
    open
    label=${plural(root.files, 'file')}
  >
    <${SearchField}
      label="Filter files"
      value=${filter}
      onChange=${setFilter}
      delayMs=${150}
    />
    ${
      rows.length > 0
        ? html`<${TreeView}
            rows=${rows}
            closed=${closed}
            onToggle=${toggle}
            selected=${selected}
            onSelect=${onSelect}
            label=${label}
          />`
        : html`<p class="muted small">No file matches.</p>`
    }
    ${
      skipped.length > 0
        ? html`<div class="changes-skipped">
            <p class="eyebrow">Not written</p>
            <${ChangeList}
              lines=${skipped.map(({ path, reason }) => ({ path, note: sentenceCase(reason) }))}
              label="Files not written"
            />
          </div>`
        : null
    }
  <//>`;
};

/**
 * Changed files as a tree beside the diff of the one selected, the first one
 * to begin with.
 *
 * @param
 * {{ id: string, label: string, files: TreeFile[], skipped?: { path: string, reason: string }[], load: ChangesLoader['diff'] }}
 * props - The id of what changed them, the tree's name, the files, the paths
 * a write leaves out, and what loads a file's diff
 * @returns {Markup} The tree and the diff
 */
export const ChangedFiles = ({ id, label, files, skipped = [], load }) => {
  const [selected, setSelected] = useState(/** @type {string | null} */ (null));
  const root = useMemo(() => buildTree(files), [files]);
  const shown =
    files.find(file => file.path === selected) ??
    treeFiles(root)[0]?.file ??
    null;

  return html`<div class="changes">
    <${FilesPane}
      label=${label}
      root=${root}
      skipped=${skipped}
      selected=${shown?.path ?? null}
      onSelect=${setSelected}
    />
    ${
      shown
        ? html`<${DiffView} id=${id} file=${shown} load=${load} />`
        : html`<p class="muted">Every file of this write is left out.</p>`
    }
  </div>`;
};

/**
 * Changed files and a diff that still load.
 *
 * @returns {Markup} The placeholder
 */
export const ChangesSkeleton = () =>
  html`<div class="changes">
    <${SkeletonCard}
      shape="list"
      rows=${18}
      class="changes-files"
      label="Loading the files…"
    />
    <${SkeletonCard}
      shape="table"
      columns=${4}
      rows=${14}
      label="Preparing the diff"
    />
  </div>`;

/**
 * The dialog's content, loaded when it opens.
 *
 * @param {{ write: any, loader: ChangesLoader }} props - The write and where
 * to load from
 * @returns {Markup} The content
 */
const ChangesBody = ({ write, loader }) => {
  const files = useResource(
    signal => loader.files(write.id, signal),
    [write.id]
  );
  const list = files.data?.files ?? [];
  const skipped = files.data?.skipped ?? [];

  if (files.loading) {
    return html`<${ChangesSkeleton} />`;
  }

  if (files.error) {
    return html`<${ErrorNotice}
      error=${files.error}
      retry=${files.reload}
      title="Could not load the files"
    />`;
  }

  if (list.length === 0 && skipped.length === 0) {
    return html`<${Empty} title="No files">This write changes no files.<//>`;
  }

  return html`<${ChangedFiles}
    id=${write.id}
    label=${`Files of write ${write.id}`}
    files=${list}
    skipped=${skipped}
    load=${loader.diff}
  />`;
};

/**
 * A write back's changes in a large dialog: its files as a tree, each
 * file's diff beside it.
 *
 * @param
 * {{ open: boolean, onClose: () => void, write: any, title?: string, loader?: ChangesLoader }}
 * props - Whether it is open, what closes it, the write, the title, and
 * where to load from (the API unless a story says otherwise)
 * @returns {Markup} The dialog
 */
export const ChangesDialog = ({
  open,
  onClose,
  write,
  title = 'Changes',
  loader = API_LOADER,
}) =>
  html`<${Modal} open=${open} onClose=${onClose} title=${title} wide="full">
    <${ChangesBody} write=${write} loader=${loader} />
  <//>`;

/**
 * A write back's counts and a button that opens its changes.
 *
 * @param {{ write: any, title?: string, loader?: ChangesLoader }} props - The
 * write, the dialog's title, and where to load from
 * @returns {Markup} The summary and the button
 */
export const WriteChanges = ({ write, title, loader }) => {
  const [open, setOpen] = useState(false);

  if (write.changes.length + write.skipped.length === 0) {
    return html`<span class="muted">0 files</span>`;
  }

  return html`<div class="write-changes">
    <${ChangeCounts} changes=${write.changes} skipped=${write.skipped} />
    <button
      type="button"
      class="small"
      aria-label=${`View changes of write ${write.id}`}
      onClick=${() => setOpen(true)}
    >
      View changes
    </button>
    <${ChangesDialog}
      open=${open}
      onClose=${() => setOpen(false)}
      write=${write}
      title=${title ?? `Changes of write ${write.id}`}
      loader=${loader}
    />
  </div>`;
};
