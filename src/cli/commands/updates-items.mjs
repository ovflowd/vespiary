import {
  advisoryCount,
  hasFixableAdvisories,
  pendingFixNote,
} from '#updates/advisories/view.mjs';
import { manualUpdateAction } from '#updates/system.mjs';
import { aheadOfRelease } from '#updates/versions.mjs';

/** @import { Column, Output } from '../types.d.ts' */

/**
 * What to run for an item: the daemon's own update, or the command to run by
 * hand. The update names its node unless it is the one the CLI talks to, so
 * a line copied from another node's section updates that node.
 *
 * @param {any} row - The item
 * @param {{ id: string, self?: boolean }} node - The node it was found on
 * @param {any[]} [scripts] - Manual commands to print after the table
 * @returns {string} The action
 */
export const actionCell = (row, node, scripts) => {
  const pending = pendingFixNote(row);

  if (pending) {
    return pending;
  }

  if (
    row.state === 'current' &&
    !row.restartPending &&
    !hasFixableAdvisories(row)
  ) {
    return aheadOfRelease(row) ? (row.note ?? '') : '';
  }

  if (row.applicable) {
    const where = node.self ? '' : ` --node ${node.id}`;

    return `vespiary updates apply ${row.id}${where}`;
  }

  if (scripts && row.command?.includes('\n')) {
    scripts.push(row);
    return manualUpdateAction({ ...row, command: 'command below' });
  }
  return manualUpdateAction(row);
};

/**
 * Keep shell scripts out of table cells, which flatten whitespace.
 * @param {Output} out - CLI output
 * @param {{ id: string, self?: boolean }} node - The node
 * @param {any[]} items - Visible updates
 * @param {string} empty - Empty table message
 * @returns {void}
 */
export const printItems = (out, node, items, empty) => {
  /** @type {any[]} */
  const scripts = [];
  /** @param {any} row - An update on this node
   * @returns {string} The action shown in the table
   */
  const action = row => actionCell(row, node, scripts);
  /** @type {Column[]} */
  const columns = [
    { key: 'id' },
    { key: 'installed' },
    { key: 'latest' },
    { key: 'state', get: stateCell },
    { key: 'security', get: advisoryCount },
    { key: 'install', label: 'how' },
    { key: 'action', get: action },
  ];
  out.table(items, columns, { empty });
  for (const { id, command } of scripts) {
    out.line(`${id}:`);
    for (const line of command.split('\n')) {
      out.line(line);
    }
  }
};

/**
 * The state of an item, with a Vespiary prerelease ahead of every release
 * shown as such rather than as current.
 *
 * @param {any} row - The item
 * @returns {string} The state
 */
const stateCell = row => (aheadOfRelease(row) ? 'pre-release' : row.state);
