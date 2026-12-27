import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { batchOptions, useBulk } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { memoryCommand } from '../lib/memory-filters.mjs';
import { BulkDialog } from './bulk-action-bar.mjs';
import { Snippet } from './snippet.mjs';

/** @import {ListProps} from './memory-list.mjs' */
/** @import {Removal,Preview} from './bulk-action-bar.mjs' */
/** @import {Markup} from '../types.d.ts' */

const commands = {
  approve: {
    label: 'Accept',
    icon: 'check',
    description: 'Accept these suggestions so future jobs can use them.',
  },
  reject: {
    label: 'Discard',
    icon: 'trash',
    description: 'Permanently remove these suggestions and their contents.',
  },
  merge: {
    label: 'Merge',
    icon: 'git-merge',
    description:
      'Append each suggestion to the memory it repeats and archive the suggestion.',
  },
  delete: {
    label: 'Delete',
    icon: 'trash',
    description: 'Permanently remove these memories and their contents.',
  },
};
/** @typedef {keyof typeof commands} Command */

/** @param {Command} action - Requested operation
 * @param {any[]} rows - Writable suggestions
 * @returns {any[]} Suggestions the operation can use
 */
const eligible = (action, rows) =>
  rows.filter(
    row => row.status === 'pending' && (action !== 'merge' || row.repeats)
  );

/** @param {Command} action - Requested operation
 * @param {any[]} targets - Reviewed suggestions
 * @param {number} skipped - Ineligible rows
 * @returns {Markup} Contents and destinations, including off-page suggestions
 */
function review(action, targets, skipped) {
  return html`${skipped || action === 'merge' ? `${plural(skipped, 'record')} skipped. Only writable suggestions${action === 'merge' ? ' with a match' : ''} qualify.` : ''}
  ${action !== 'reject' && targets.some(item => item.reviewerId) && html`<strong>Check for personal details. These suggestions may share information from Mine with others.</strong>`}
  ${targets.map(
    item =>
      html`<details class="break-anywhere">
        <summary>
          ${item.title}${action === 'merge' ? ` → ${item.repeats.title}` : ''}
        </summary>
        <${Snippet} text=${item.body} caption="Exact text" compact />
      </details>`
  )}`;
}

/** @param {ListProps} props - Visible rows and permissions
 * @returns {{check:(row:any)=>Markup,bar:Markup}} Selection controls
 */
export function useMemorySelection({
  items,
  pages,
  personal,
  admin,
  bulkChange,
}) {
  const bulk = useBulk(
    'memories',
    pages ?? items,
    i => i.id,
    i => i.title
  );
  const [action, choose] = useState(/** @type {Command|null} */ (null));
  /** @param {any} item - Selected row
   * @returns {boolean} Whether the caller can change it */
  const writable = item => Boolean(item.scope === 'person' ? personal : admin);
  const selected = bulk.selected.filter(writable);
  /** @param {Command} command - Selected command
   * @returns {Removal} Scope preview and confirmed action */
  const dialog = command =>
    scope(command, bulk, writable, { items, bulkChange });
  const actions = [];
  if (bulkChange) {
    for (const command of /** @type {const} */ ([
      'approve',
      'reject',
      'merge',
    ])) {
      const count = eligible(command, selected).length;
      if (count) {
        actions.push({
          ...commands[command],
          count,
          /** Open one confirmation for this action.
           * @returns {void} No value */
          run: () => choose(command),
        });
      }
    }
  }
  const remove =
    bulkChange &&
    selected.length === bulk.selected.length &&
    selected.some(item => item.status !== 'pending')
      ? dialog('delete')
      : undefined;
  return {
    check: bulk.check,
    bar: html`${bulk.bar(actions, remove)}
    ${action && html`<${BulkDialog} count=${bulk.selected.length} total=${pages?.total ?? items.length} remove=${dialog(action)} close=${() => choose(null)} />`}`,
  };
}

/** Send the reviewed revisions in one request. Resolve titles locally so
 * the server never has to echo the contents of an inaccessible memory.
 * @param {string} action - Common command
 * @param {any[]} items - Reviewed rows
 */
export async function changeMemories(action, items) {
  const targets = items.map(item => ({
    id: item.id,
    revision: item.revision,
    into: memoryCommand(action, item).into,
  }));
  try {
    await api.post(
      '/memories',
      { action, targets },
      batchOptions(items.length)
    );
  } catch (error) {
    const failure = /** @type {any} */ (error);
    const item = items.find(row => row.id === failure.details?.id);
    if (item) {
      throw new Error(`“${item.title}” — ${failure.message}`, {
        cause: error,
      });
    }
    throw error;
  }
}

/** @param {Command} command - Requested operation
 * @param {ReturnType<typeof useBulk<any>>} bulk - Current selection
 * @param {(row:any)=>boolean} writable - Caller permissions
 * @param {ListProps} props - Visible rows and writer
 * @returns {Removal} Scope preview and confirmed action */
function scope(command, bulk, writable, { items, bulkChange }) {
  return {
    label: commands[command].label,
    title:
      command === 'delete'
        ? undefined
        : `${commands[command].label} suggestions?`,
    danger: command === 'delete' || command === 'reject',
    description: commands[command].description,
    allReason:
      command === 'delete' && !items.every(writable)
        ? 'Some memories are read-only.'
        : undefined,
    /**
     * Capture exactly the rows shown for this scope.
     * @param {boolean} all - Include every page
     * @returns {Promise<Preview>} Rows to confirm
     */
    preview: async all => {
      let rows = bulk.selected;
      if (all) {
        rows = await bulk.allRows();
      }
      if (command === 'delete' && !rows.every(writable)) {
        throw new Error('Some memories are read-only.');
      }
      const targets =
        command === 'delete' ? rows : eligible(command, rows.filter(writable));
      return {
        count: targets.length,
        expected: JSON.stringify(targets),
        note:
          command === 'delete'
            ? ''
            : review(command, targets, rows.length - targets.length),
      };
    },
    /**
     * Apply the preview, including its original revisions.
     * @param {boolean} all - Include every page
     * @param {string} [expected] - Reviewed rows
     */
    run: async (all, expected) => {
      if (!expected || !bulkChange) {
        throw new Error('Review the selection again.');
      }
      const targets = JSON.parse(expected);
      if (
        !targets.every(writable) ||
        (!all &&
          expected !==
            JSON.stringify(
              command === 'delete'
                ? bulk.selected
                : eligible(command, bulk.selected.filter(writable))
            ))
      ) {
        throw new Error('Review the selection again.');
      }
      await bulkChange(command, targets);
      bulk.clear();
    },
  };
}
