import { advisoriesOf, fixableAdvisories } from '#updates/advisories/view.mjs';

/** @import { Check, Client } from '../types.d.ts' */

const CHECK = { id: 'advisories', label: 'security advisories' };

/** The most components named in the detail. */
const NAMED = 5;

/**
 * A component with advisories a newer version fixes, such as
 * `Claude Code 2.1.0 on build-1 (2, fixed in 2.1.251)`.
 *
 * @param {any} node - A row of `GET /updates`
 * @param {any} item - The component
 * @returns {string} The words
 */
const describeItem = (node, item) => {
  const fixable = fixableAdvisories(item);
  const fixes = [...new Set(fixable.map(advisory => advisory.fixed))];

  return `${item.label} ${item.installed} on ${node.name} (${fixable.length}, fixed in ${fixes.join(', ')})`;
};

/**
 * The check of what the nodes' last reports say of security advisories: a
 * warning when an installed component has one a newer version fixes, and
 * what could not be checked.
 *
 * @param {any[]} nodes - The rows of `GET /updates`
 * @returns {Check} The check
 */
export const advisoriesFromNodes = nodes => {
  const checked = nodes.filter(node => node.report?.advisories);

  if (checked.length === 0) {
    return {
      ...CHECK,
      status: 'skip',
      detail: 'no node has looked them up yet (vespiary updates check)',
    };
  }

  if (checked.every(node => !node.report.advisories.enabled)) {
    return { ...CHECK, status: 'skip', detail: 'off (updates.advisories)' };
  }

  const fixable = checked.flatMap(node =>
    node.report.items
      .filter((/** @type {any} */ item) => fixableAdvisories(item).length > 0)
      .map((/** @type {any} */ item) => describeItem(node, item))
  );
  const failed = checked
    .filter(node => node.report.advisories.error)
    .map(node => `${node.name}: ${node.report.advisories.error}`);
  const unfixed = checked
    .flatMap(node => node.report.items)
    .flatMap((/** @type {any} */ item) => advisoriesOf(item))
    .filter(advisory => advisory.fixed === null).length;
  const more =
    fixable.length > NAMED ? `, and ${fixable.length - NAMED} more` : '';
  const notes = [
    failed.length > 0 ? `could not check ${failed.join('; ')}` : null,
    unfixed > 0 ? `${unfixed} without a fix yet` : null,
  ].filter(Boolean);
  const tail = notes.length > 0 ? `; ${notes.join('; ')}` : '';

  if (fixable.length > 0) {
    return {
      ...CHECK,
      status: 'warn',
      detail: `fixed in a newer version: ${fixable.slice(0, NAMED).join(', ')}${more}; update them (vespiary updates ls --security)${tail}`,
    };
  }

  return {
    ...CHECK,
    status: failed.length > 0 ? 'info' : 'ok',
    detail: `none with a fix available${tail}`,
  };
};

/**
 * The security advisories check, from the daemon's updates report.
 *
 * @param {() => Promise<Client>} connect - Connects to the daemon
 * @param {{ up: boolean }} state - Whether the daemon answered
 * @returns {Promise<Check>} The check
 */
export const advisoriesCheck = async (connect, { up }) => {
  if (!up) {
    return { ...CHECK, status: 'skip', detail: 'needs the daemon' };
  }

  try {
    const client = await connect();
    const body = await client.get('/updates');

    return advisoriesFromNodes(body.nodes ?? []);
  } catch (error) {
    return {
      ...CHECK,
      status: 'skip',
      detail: /** @type {Error} */ (error).message,
    };
  }
};
