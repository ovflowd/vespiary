import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  ChangeCounts,
  ChangedFiles,
  ChangesDialog,
  ChangesSkeleton,
  WriteChanges,
} from '../changes-dialog.mjs';
import { DiffContent, DiffView, PatchTable } from '../diff-view.mjs';
import { StatusMark, TreeView } from '../tree-view.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ChangesLoader } from '../changes-dialog.mjs' */

const PRICING = `@@ -1,6 +1,7 @@
 <section class="plans">
-  <h2>Plans for 2026</h2>
+  <h2>Plans for 2027</h2>
+  <p class="note">Prices include VAT.</p>
   <ul>
     <li>Starter</li>
     <li>Team</li>
@@ -40,3 +41,3 @@ footer
 <footer>
-  <a href="/plans-2026">Old plans</a>
+  <a href="/plans">All plans</a>
 </footer>
\\ No newline at end of file
`;

const LONG_PATH =
  'pricing/assets/localisation/translations/regional-variants/de-at/checkout-confirmation-email.html';

const FILES = [
  { path: 'pricing/index.html', status: 'modify', additions: 3, deletions: 2 },
  { path: 'pricing/plans.json', status: 'add', additions: 24, deletions: 0 },
  {
    path: 'pricing/plans-2026.json',
    status: 'delete',
    additions: 0,
    deletions: 22,
  },
  {
    path: 'pricing/styles/plans.css',
    status: 'rename',
    oldPath: 'pricing/styles/pricing.css',
    additions: 1,
    deletions: 1,
  },
  {
    path: 'pricing/img/team.png',
    status: 'modify',
    additions: 0,
    deletions: 0,
    binary: true,
  },
  {
    path: 'pricing/data/prices.csv',
    status: 'modify',
    additions: 9000,
    deletions: 8800,
  },
  { path: LONG_PATH, status: 'add', additions: 120, deletions: 0 },
  { path: 'sitemap.xml', status: 'modify', additions: 1, deletions: 0 },
];

const WRITE = {
  id: 'sw_01demo',
  changes: FILES.flatMap(file =>
    file.status === 'rename'
      ? [
          { path: file.oldPath, action: 'delete' },
          { path: file.path, action: 'add' },
        ]
      : [{ path: file.path, action: file.status }]
  ),
  skipped: [{ path: 'pricing/uploads/hero.mp4', reason: 'excluded' }],
};

/**
 * The diff a fake API answers for a file.
 *
 * @param {string} path - The path
 * @returns {any} The diff
 */
const diffOf = path => {
  const file = FILES.find(item => item.path === path);
  const base = { path, status: file?.status, oldPath: file?.oldPath };

  if (file?.binary) {
    return { ...base, binary: true, truncated: false, patch: '' };
  }

  if (path.endsWith('.csv')) {
    return { ...base, binary: false, truncated: true, patch: '' };
  }

  return { ...base, binary: false, truncated: false, patch: PRICING };
};

/**
 * A loader answering from the files above.
 *
 * @param {{ files?: any[], skipped?: any[], fail?: boolean }} [options] -
 * Other files, other skipped paths, or a failure
 * @returns {ChangesLoader} The loader
 */
const fakeLoader = (options = {}) => ({
  files: async () => {
    if (options.fail) {
      throw new Error('the commits of write sw_01demo are not on this node');
    }

    return {
      files: options.files ?? FILES,
      skipped: options.skipped ?? WRITE.skipped,
    };
  },
  diff: async (_write, path) => diffOf(path),
});

/**
 * The dialog, open from the start.
 *
 * @param {any} props - Its props, without `open` and `onClose`
 * @returns {any} The dialog
 */
const Opened = props => {
  const [open, setOpen] = useState(true);

  return html`<button type="button" onClick=${() => setOpen(true)}>Open</button>
    <${ChangesDialog}
      ...${props}
      open=${open}
      onClose=${() => setOpen(false)}
    />`;
};

/**
 * Waits for the dialog to open and its first content to load.
 *
 * @param {{ canvasElement: HTMLElement }} context - The story's root
 * @returns {Promise<void>} Settles once loaded
 */
const loaded = async ({ canvasElement }) => {
  await waitFor(() =>
    expect(canvasElement.querySelector('dialog')?.open).toBe(true)
  );
  await waitFor(() =>
    expect(canvasElement.querySelector('dialog [role="status"]')).toBeNull()
  );
};

/**
 * The file row of a path.
 *
 * @param {HTMLElement} root - The story's root
 * @param {string} path - The path
 * @returns {HTMLElement} The row
 */
const rowOf = (root, path) =>
  /** @type {HTMLElement} */ (root.querySelector(`[data-path="${path}"]`));

/** @type {Meta<typeof ChangesDialog>} */
export default {
  title: 'Overlays/ChangesDialog',
  component: ChangesDialog,
  subcomponents: {
    WriteChanges,
    ChangeCounts,
    ChangedFiles,
    ChangesSkeleton,
    TreeView,
    StatusMark,
    DiffContent,
    DiffView,
    PatchTable,
  },
  args: {
    write: WRITE,
    title: 'Changes to marketing-site',
    loader: fakeLoader(),
  },
  render: args => html`<${Opened} ...${args} />`,
  play: loaded,
};

/**
 * Several statuses, long paths and a skipped file. The first file shows; the
 * arrow keys move through the tree and Enter shows a file too large to show,
 * then a binary one.
 *
 * @type {StoryObj<typeof ChangesDialog>}
 */
export const Mixed = {
  play: async context => {
    const { canvasElement } = context;
    await loaded(context);
    const first = rowOf(canvasElement, LONG_PATH);
    expect(first.getAttribute('aria-selected')).toBe('true');
    await waitFor(() =>
      expect(canvasElement.querySelector('table.patch')).not.toBeNull()
    );
    first.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    const csv = rowOf(canvasElement, 'pricing/data/prices.csv');
    await waitFor(() => expect(csv.getAttribute('aria-selected')).toBe('true'));
    await waitFor(() =>
      expect(canvasElement.querySelector('.diff-body')?.textContent).toMatch(
        /Too large to show/
      )
    );
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    const png = rowOf(canvasElement, 'pricing/img/team.png');
    await waitFor(() => expect(png.getAttribute('aria-selected')).toBe('true'));
    await waitFor(() =>
      expect(canvasElement.querySelector('.diff-body')?.textContent).toMatch(
        /Binary file/
      )
    );
  },
};

/**
 * A text file's patch, with its hunks and line numbers.
 *
 * @type {StoryObj<typeof ChangesDialog>}
 */
export const Patch = {
  args: {
    loader: fakeLoader({ files: [FILES[0]], skipped: [] }),
    write: { ...WRITE, changes: [WRITE.changes[0]], skipped: [] },
  },
  play: async context => {
    await loaded(context);
    await waitFor(() =>
      expect(context.canvasElement.querySelectorAll('tr.add').length).toBe(3)
    );
  },
};

/**
 * Closing a folder hides its files; the filter finds them again.
 *
 * @type {StoryObj<typeof ChangesDialog>}
 */
export const FoldersAndFilter = {
  play: async context => {
    const { canvasElement } = context;
    await loaded(context);
    const folder = rowOf(canvasElement, 'pricing');
    folder.focus();
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() =>
      expect(folder.getAttribute('aria-expanded')).toBe('false')
    );
    expect(rowOf(canvasElement, 'pricing/index.html')).toBeNull();
    const filter = /** @type {HTMLInputElement} */ (
      canvasElement.querySelector('dialog input[type="search"]')
    );
    await userEvent.type(filter, 'plans');
    await waitFor(() =>
      expect(rowOf(canvasElement, 'pricing/plans.json')).not.toBeNull()
    );
    expect(rowOf(canvasElement, 'sitemap.xml')).toBeNull();
    const found = rowOf(canvasElement, 'pricing');
    expect(found.getAttribute('aria-expanded')).toBe('true');
    found.focus();
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() =>
      expect(rowOf(canvasElement, 'pricing/plans.json')).toBeNull()
    );
    expect(found.getAttribute('aria-expanded')).toBe('false');
  },
};

/**
 * A filter that hides the file shown still leaves a row Tab reaches.
 *
 * @type {StoryObj<typeof ChangesDialog>}
 */
export const FilterHidesShown = {
  play: async context => {
    const { canvasElement } = context;
    await loaded(context);
    const filter = /** @type {HTMLInputElement} */ (
      canvasElement.querySelector('dialog input[type="search"]')
    );
    await userEvent.type(filter, 'sitemap');
    await waitFor(() => expect(rowOf(canvasElement, LONG_PATH)).toBeNull());
    expect(
      canvasElement.querySelectorAll('[role="treeitem"][tabindex="0"]').length
    ).toBe(1);
  },
};

const HIDDEN_PATH = 'docs/run\u202egnp.md';

/**
 * Characters that hide or reorder text show as marks in the tree, the path
 * above the diff and its lines.
 *
 * @type {StoryObj<typeof ChangesDialog>}
 */
export const HiddenCharacters = {
  args: {
    write: {
      ...WRITE,
      changes: [{ path: HIDDEN_PATH, action: 'modify' }],
      skipped: [],
    },
    loader: {
      files: async () => ({
        files: [
          {
            path: HIDDEN_PATH,
            status: 'rename',
            oldPath: 'docs/old\u200b.md',
            additions: 1,
            deletions: 0,
          },
        ],
        skipped: [],
      }),
      diff: async (_write, path) => ({
        path,
        status: 'rename',
        binary: false,
        truncated: false,
        patch: '@@ -0,0 +1 @@\n+Keep\u202e this\u200b\n',
      }),
    },
  },
  play: async context => {
    await loaded(context);
    await waitFor(() =>
      expect(context.canvasElement.querySelectorAll('tr.add').length).toBe(1)
    );
    const text = context.canvasElement.querySelector('dialog')?.textContent;
    await expect(text).not.toMatch(/[\u200b\u202e]/);
    await expect(text).toContain('Keep\ufffd this\ufffd');
    await expect(text).toContain('run\ufffdgnp.md');
  },
};

/**
 * A file moved with no edit, and an empty file added: no hunk, and a
 * sentence that says why.
 *
 * @type {StoryObj<typeof ChangesDialog>}
 */
export const NoLines = {
  args: {
    write: {
      ...WRITE,
      changes: [
        { path: 'docs/a.md', action: 'delete' },
        { path: 'docs/b.md', action: 'add' },
      ],
      skipped: [],
    },
    loader: {
      files: async () => ({
        files: [
          {
            path: 'docs/b.md',
            status: 'rename',
            oldPath: 'docs/a.md',
            additions: 0,
            deletions: 0,
          },
        ],
        skipped: [],
      }),
      diff: async (_write, path) => ({
        path,
        status: 'rename',
        oldPath: 'docs/a.md',
        binary: false,
        truncated: false,
        patch:
          'diff --git a/docs/a.md b/docs/b.md\nsimilarity index 100%\nrename from docs/a.md\nrename to docs/b.md\n',
      }),
    },
  },
  play: async context => {
    await loaded(context);
    await waitFor(() =>
      expect(
        context.canvasElement.querySelector('.diff-body')?.textContent
      ).toMatch(/Moved with no changes/)
    );
  },
};

/** @type {StoryObj<typeof ChangesDialog>} */
export const Empty = {
  args: {
    write: { ...WRITE, changes: [], skipped: [] },
    loader: fakeLoader({ files: [], skipped: [] }),
  },
};

/** @type {StoryObj<typeof ChangesDialog>} */
export const OnlySkipped = {
  args: {
    write: { ...WRITE, changes: [] },
    loader: fakeLoader({ files: [] }),
  },
};

/** @type {StoryObj<typeof ChangesDialog>} */
export const FailedToLoad = {
  args: { loader: fakeLoader({ fail: true }) },
};

/**
 * The counts and button a table cell or an approval shows.
 *
 * @type {StoryObj<typeof WriteChanges>}
 */
export const Summary = {
  render: () => html`<${WriteChanges} write=${WRITE} loader=${fakeLoader()} />`,
  play: async ({ canvasElement }) => {
    expect(canvasElement.textContent).toMatch(/1 file not written/);
  },
};

/** @type {StoryObj<typeof ChangesDialog>} */
export const LoadingFiles = {
  args: { loader: { ...fakeLoader(), files: () => new Promise(() => {}) } },
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(canvasElement.querySelector('.changes .sk-list')).toBeVisible()
    );
    await expect(
      canvasElement.querySelector('.changes .sk-table')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChangesDialog>} */
export const LoadingDiff = {
  args: { loader: { ...fakeLoader(), diff: () => new Promise(() => {}) } },
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(canvasElement.querySelector('.diff-body .sk-row')).toBeVisible()
    );
    await expect(canvasElement.querySelector('.changes-files')).toBeVisible();
  },
};
