import { useMemo, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { noLinesReason, parsePatch } from '../lib/patch.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { visibleName, visibleSource } from '../lib/visible-text.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { Markdown } from './markdown.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { crossfade, LoadingStatus, SkeletonRow } from './skeleton.mjs';
import { Tabs, TabPanel } from './tabs.mjs';
import { StatusMark } from './tree-view.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { TreeFile } from '../lib/file-tree.mjs' */
/** @import { PatchLine } from '../lib/patch.mjs' */

/** Lines rendered per batch. */
const PATCH_ROW_LIMIT = 3000;

/** The sign each kind of line shows. */
const SIGNS = /** @type {Record<string, string>} */ ({
  add: '+',
  delete: '−',
});

/**
 * One line of a patch: a hunk header or note across the row, or a line with
 * its numbers and sign.
 *
 * @param {{ line: PatchLine }} props - The line
 * @returns {Markup} The table row
 */
const PatchRow = ({ line }) =>
  line.kind === 'hunk' || line.kind === 'note'
    ? html`<tr class=${line.kind}>
        <td colspan="4">${line.text}</td>
      </tr>`
    : html`<tr class=${line.kind}>
        <td class="number">${line.old ?? ''}</td>
        <td class="number">${line.new ?? ''}</td>
        <td class="sign">${SIGNS[line.kind] ?? ''}</td>
        <td class="text">${line.text}</td>
      </tr>`;

/**
 * A patch as a table of lines: old and new line numbers, the sign, the
 * text. Every line is a text node: nothing in a file turns into markup.
 *
 * @param {{ patch: string, path: string }} props - The patch and its file
 * @returns {Markup} The table
 */
export const PatchTable = ({ patch, path }) => {
  const lines = useMemo(() => parsePatch(patch), [patch]);

  const { items, paging } = useWindowedList(lines, path, PATCH_ROW_LIMIT);

  if (lines.length === 0) {
    return html`<p class="muted">${noLinesReason(patch)}</p>`;
  }

  return html`<table class="patch">
      <caption class="sr-only">
        Changes to ${visibleName(path)}
      </caption>
      <thead class="sr-only">
        <tr>
          <th scope="col">Old line</th>
          <th scope="col">New line</th>
          <th scope="col">Change</th>
          <th scope="col">Text</th>
        </tr>
      </thead>
      <tbody>
        ${items.map(line => html`<${PatchRow} line=${line} />`)}
        ${paging?.next ? html`<${SkeletonRow} columns=${4} />` : null}
      </tbody>
    </table>
    ${paging ? html`<${PagingFooter} table paging=${paging} />` : null}`;
};

/** A byte order mark only says how the file is encoded, and before a heading it
 * would stop it from being one. The patch still marks it.
 * @param {string} source - A Markdown file
 * @returns {string} The file as the preview renders it */
const previewSource = source => visibleSource(source.replace(/^\ufeff/, ''));

/**
 * What a loaded diff shows: its patch, or why there is none.
 *
 * @param {{ diff: any, path: string }} props - The diff and its file
 * @returns {Markup} The content
 */
export const DiffContent = ({ diff, path }) => {
  const cut = diff.truncated
    ? html`<p class="muted small">Cut short: only the start is shown.</p>`
    : null;
  if (diff.binary) {
    // A single NUL byte makes a source file binary: it must stay readable.
    return diff.patch
      ? html`${cut}
          <details open=${!diff.patch.includes('\uFFFD')}>
            <summary>Binary file: show it read as text</summary>
            <${PatchTable} key=${path} patch=${diff.patch} path=${path} />
          </details>`
      : html`<p class="muted">Binary file: its changes are not shown.</p>`;
  }

  if (diff.truncated && !diff.patch) {
    return html`<p class="muted">Too large to show here.</p>`;
  }

  const patch = html`${cut}
    <${PatchTable} key=${path} patch=${diff.patch} path=${path} />`;
  return diff.markdown
    ? html`<${MarkdownDiff}
        key=${path}
        patch=${patch}
        markdown=${{ ...diff.markdown, source: previewSource(diff.markdown.source) }}
      />`
    : patch;
};

/**
 * @param {{patch:Markup,markdown:{source:string,truncated:boolean}}} props - Patch and rendered file
 * @returns {Markup} Markup for “File view”, or no content when hidden.
 */
const MarkdownDiff = ({ patch, markdown }) => {
  const id = usePrefixedId('diff');
  const [active, setActive] = useState(id);
  return html`<${Tabs}
      tabs=${[
        { id, label: 'Patch' },
        { id: `${id}-preview`, label: 'Preview' },
      ]}
      value=${active}
      onChange=${setActive}
      label="File view"
    />
    <${TabPanel} id=${active}>
      ${
        active === id
          ? patch
          : html`<${Markdown}
                source=${markdown.source}
                openRouteLinksInNewTab
              />
              ${markdown.truncated ? html`<p class="muted small">Markdown preview limit reached.</p>` : null}`
      }
    <//>`;
};

/**
 * One file's diff, loaded when it is shown: its status and path with a copy
 * button, then the patch, or why there is none.
 *
 * @param
 * {{ id: string, file: TreeFile, load: (id: string, path: string, signal: AbortSignal) => Promise<any> }}
 * props - The id of what changed the file, the file and what loads its diff
 * @returns {Markup} The pane
 */
export const DiffView = ({ id, file, load }) => {
  const diff = useResource(
    signal => load(id, file.path, signal),
    [id, file.path]
  );
  let content = null;
  const path = visibleName(file.path);

  if (diff.loading) {
    content = html`<${LoadingStatus} label="Loading the diff…" />
      <table class="patch" ref=${crossfade} aria-busy="true" aria-hidden="true">
        <tbody>
          <${SkeletonRow} columns=${4} count=${14} />
        </tbody>
      </table>`;
  } else if (diff.error) {
    content = html`<${ErrorNotice}
      error=${diff.error}
      retry=${diff.reload}
      title="Could not load the diff"
    />`;
  } else if (diff.data) {
    content = html`<${DiffContent} diff=${diff.data} path=${file.path} />`;
  }

  return html`<section class="diff-view" aria-label=${`Diff of ${path}`}>
    <header class="diff-head">
      <${StatusMark} status=${file.status} />
      <div class="diff-file">
        <code class="diff-path">${path}</code>
        ${
          file.oldPath
            ? html`<div class="muted small">
                from <code>${visibleName(file.oldPath)}</code>
              </div>`
            : null
        }
      </div>
      <${CopyButton}
        compact
        text=${file.path}
        label="Copy path"
        name=${`Copy path ${path}`}
      />
    </header>
    <div
      class="diff-body"
      role="region"
      aria-label=${`Lines of ${path}`}
      tabindex="0"
    >
      ${content}
    </div>
  </section>`;
};
