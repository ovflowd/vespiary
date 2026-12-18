import {
  advisoriesOf,
  advisoryLine,
  hasFixableAdvisories,
} from '#updates/advisories/view.mjs';
import { listedUpdate } from '#updates/versions.mjs';

/** @import { CommandContext } from '../types.d.ts' */

/**
 * Whether the default listing shows a component: an update, or an advisory
 * a newer version fixes.
 *
 * @param {any} item - The component
 * @returns {boolean} True when it is listed
 */
export const listed = item => listedUpdate(item) || hasFixableAdvisories(item);

/**
 * The components a listing shows: with `security`, those with advisories;
 * with `all`, every one; else those with something to do.
 *
 * @param {any[]} items - The components
 * @param {{ all: boolean, security?: boolean }} options - The listing
 * @returns {any[]} The components
 */
export const shownItems = (items, { all, security }) => {
  if (security) {
    return items.filter(item => advisoriesOf(item).length > 0);
  }

  return all ? items : items.filter(listed);
};

/**
 * A row of `GET /updates` with only the components that have advisories.
 *
 * @param {any} node - The row
 * @returns {any} The row
 */
export const securityOnly = node =>
  node.report
    ? {
        ...node,
        report: {
          ...node.report,
          items: shownItems(node.report.items, { all: false, security: true }),
        },
      }
    : node;

/**
 * Prints each shown component's advisories, and why a lookup failed.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @param {any[]} items - The components shown
 * @returns {void}
 */
export const printAdvisories = ({ out }, node, items) => {
  const status = node.report?.advisories;

  if (status?.error) {
    out.warn(`could not check security advisories: ${status.error}`);
  }

  for (const item of items) {
    const advisories = advisoriesOf(item);

    if (advisories.length > 0) {
      out.line(`${item.id} security advisories:`);

      for (const advisory of advisories) {
        out.line(`  ${advisoryLine(advisory)}`);
      }
    }
  }
};
