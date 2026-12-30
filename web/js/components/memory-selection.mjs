import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { batchOptions, useBulk } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { memoryCommand } from '../lib/memory-filters.mjs';
import { BulkDialog } from './bulk-dialog.mjs';

/** @import {ListProps} from './memory-list.mjs' */
/** @import {BulkAction} from './bulk-action-bar.mjs' */
/** @import {Removal,Preview} from './bulk-dialog.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @import { BulkItem } from './bulk-confirmation.d.ts' */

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
  return html`${skipped ? `${plural(skipped, 'record')} skipped. Only writable suggestions${action === 'merge' ? ' with a match' : ''} qualify.` : ''}
  ${action !== 'reject' && targets.some(item => item.reviewerId) && html`<strong>Check for personal details. These suggestions may share information from Mine with others.</strong>`} `;
}

/** @param {ListProps} props - Visible rows and permissions
 * @returns {{check:(row:any)=>Markup,bar:Markup}} Selection controls
 */
export function useMemorySelection({
  items,
  pages,
  personal,
  admin,
  applyBatch,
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
    scope(command, bulk, writable, { items, applyBatch });
  const actions = [];
  if (applyBatch) {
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
  actions.push(...stateActions(bulk, items, writable, applyBatch));
  const remove =
    applyBatch &&
    selected.length === bulk.selected.length &&
    selected.some(item => item.status !== 'pending')
      ? dialog('delete')
      : undefined;
  return {
    check: bulk.check,
    bar: html`${bulk.bar(actions, remove)}
    ${action && html`<${BulkDialog} count=${bulk.selected.length} total=${bulk.total} more=${bulk.more} remove=${dialog(action)} close=${() => choose(null)} />`}`,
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

/**
 * @param {Command} command - Requested operation
 * @param {any} item - A reviewed memory
 * @returns {BulkItem} Title and the text or merge destination
 */
const reviewedMemory = (command, item) => ({
  title: item.title,
  detail:
    command === 'merge'
      ? `Adds to ${item.repeats.title}
${item.body}`
      : item.body,
});

/** @param {Command} command - Requested operation
 * @param {ReturnType<typeof useBulk<any>>} bulk - Current selection
 * @param {(row:any)=>boolean} writable - Caller permissions
 * @param {ListProps} props - Visible rows and writer
 * @returns {Removal} Scope preview and confirmed action */
function scope(command, bulk, writable, { items, applyBatch }) {
  return {
    label: commands[command].label,
    noun: command === 'delete' ? 'memory' : 'suggestion',
    plural: command === 'delete' ? 'memories' : 'suggestions',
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
        items: targets.map(item => reviewedMemory(command, item)),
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
      if (!expected || !applyBatch) {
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
      await applyBatch(targets, command);
      bulk.clear();
    },
  };
}

/** @param {{selected:any[],clear:()=>void}} bulk - Captured selection
 * @param {any[]} items - Visible memories
 * @param {(item:any)=>boolean} writable - Row permission
 * @param {ListProps['applyBatch']} applyBatch - Batch writer
 * @returns {BulkAction[]} Permitted state changes */
function stateActions(bulk, items, writable, applyBatch) {
  /** @param {string} label - Command name
   * @param {string} icon - Command icon
   * @param {string} action - Existing memory command
   * @param {(item:any)=>boolean} applies - Same states as row actions
   * @returns {BulkAction} Counted command */
  function command(label, icon, action, applies) {
    const targets = bulk.selected.filter(
      item => writable(item) && applies(item)
    );
    return {
      label,
      icon,
      count: targets.length,
      reason: targets.length
        ? null
        : 'Select editable memories in the right state.',
      /** Apply the captured state once. */
      async run() {
        try {
          await applyBatch?.(targets, action);
        } finally {
          bulk.clear();
        }
      },
    };
  }
  return applyBatch && items.some(writable)
    ? [
        command(
          'Archive',
          'archive',
          'archive',
          item => item.status === 'active'
        ),
        command(
          'Restore',
          'undo',
          'restore',
          item => item.status === 'archived'
        ),
        command(
          'Pin',
          'pin',
          'pin',
          item => item.status === 'active' && !item.pinned
        ),
        command(
          'Unpin',
          'pin',
          'pin',
          item => item.status === 'active' && item.pinned
        ),
      ]
    : [];
}
