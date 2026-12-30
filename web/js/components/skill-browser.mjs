import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { buildTree, treeRows } from '../lib/file-tree.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Disclosure } from './disclosure.mjs';
import { SkillFile } from './skill-files.mjs';
import { TreeView, useClosedFolders } from './tree-view.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Scrolls the tree to the file shown first, which follows every folder. Only
 * the tree moves: `scrollIntoView` would scroll the page too.
 *
 * @param {HTMLElement | null} tree - The disclosure that holds the tree
 */
const revealSelected = tree => {
  const box = tree?.querySelector('.disclosure-body');
  const row = tree?.querySelector('[aria-selected="true"]');

  if (box && row) {
    const { bottom, height } = row.getBoundingClientRect();

    box.scrollTop = bottom + height - box.getBoundingClientRect().bottom;
  }
};

/**
 * A skill's files as a tree beside the one selected, its instructions to begin
 * with.
 *
 * @param {{ files: Record<string, string> }} props - Text by path
 * @returns {Markup} The tree and the source
 */
export const SkillBrowser = ({ files }) => {
  const [selected, select] = useState('SKILL.md');
  const [closed, toggle] = useClosedFolders('');
  const tree = useRef(/** @type {HTMLDetailsElement | null} */ (null));
  const root = buildTree(Object.keys(files).map(path => ({ path })));

  useLayoutEffect(() => revealSelected(tree.current), []);

  return html`<div class="skill-browser">
    <div class="skill-files">
      <${Disclosure}
        class="changes-files"
        open
        boxRef=${tree}
        label=${plural(root.files, 'file')}
      >
        <${TreeView}
          rows=${treeRows(root, { closed })}
          closed=${closed}
          onToggle=${toggle}
          selected=${selected}
          onSelect=${select}
          label="Files"
        />
      <//>
      <${SkillFile}
        key=${selected}
        path=${selected}
        text=${files[selected]}
        tools
      />
    </div>
  </div>`;
};
