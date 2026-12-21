import { hasFixableAdvisories } from '#updates/advisories/view.mjs';
import { SYSTEM_PACKAGES_TARGET } from '#updates/constants.mjs';
import { unchecked } from '#updates/versions.mjs';

import { formatTime } from '../format.mjs';
import { printItems } from './updates-items.mjs';
import { listed, printAdvisories, shownItems } from './updates-security.mjs';

/** @import {CommandContext} from '../types.d.ts' */

/**
 * Prints a node's pending update and the outcome of its last one.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @returns {void}
 */
const printUpdateState = ({ out }, node) => {
  if (node.request) {
    const detail = node.request.detail ? `: ${node.request.detail}` : '';
    const state = node.request.cancelling ? 'cancelling' : node.request.state;
    const what = node.request.packages
      ? `system packages (${node.request.packages.map((/** @type {any} */ entry) => entry.name).join(', ')})`
      : `${node.request.target} ${node.request.version}`;

    out.info(`pending: ${what}, ${state}${detail}`);
  }

  const last = node.report?.last;

  if (!last) {
    return;
  }

  const text =
    last.target === SYSTEM_PACKAGES_TARGET
      ? `last update: system packages, ${last.note ?? 'no change'}`
      : `last update: ${last.target} ${last.from ?? '?'} -> ${last.to ?? '?'}`;

  if (last.ok) {
    out.success(text);
  } else {
    out.warn(`${text} failed: ${last.error ?? 'unknown error'}`);
  }
};

/**
 * Prints one node's report and its pending request: every component with
 * `all`, those with security advisories with `security`, else only those
 * with an update or an advisory a newer version fixes.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @param {{ all: boolean, security?: boolean }} [options] - Which components
 * to list
 * @returns {void}
 */
export const printNode = (ctx, node, { all, security } = { all: true }) => {
  const { out } = ctx;
  const checked = node.report
    ? `checked ${formatTime(node.report.checkedAt)}`
    : 'not checked yet';

  out.line(
    `${node.name} (${node.id}${node.self ? ', this node' : ''}), ${checked}`
  );

  printUpdateState(ctx, node);

  /** @type {any[]} */
  const items = node.report?.items ?? [];

  const shown = shownItems(items, { all, security });

  let empty = 'run vespiary updates check';

  if (node.report) {
    empty = security ? 'no known security advisories' : 'nothing to update';
  }

  printItems(out, node, shown, empty);
  printAdvisories(
    ctx,
    node,
    security ? shown : shown.filter(hasFixableAdvisories)
  );
  printSystem(ctx, node);
  out.line();
};

/**
 * Prints what the root helper could upgrade on a node, and how.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} node - A row of `GET /updates`
 * @returns {void}
 */
const printSystem = ({ out }, node) => {
  const system = node.report?.system;
  /** @type {any[]} */
  const packages = system?.packages ?? [];

  if (!system || packages.length === 0) {
    return;
  }

  const list = packages
    .map(entry => `${entry.name} ${entry.installed} -> ${entry.candidate}`)
    .join(', ');
  const where = node.self ? '' : ` --node ${node.id}`;

  out.line(`system packages: ${list}`);

  if (system.helper === 'installed') {
    out.line(
      `  apply: vespiary updates apply system${where} (needs an approval)`
    );
  } else if (system.helper !== 'unsupported') {
    out.line(
      '  the system update helper is not installed for this daemon: sudo vespiary install system-updates'
    );
  }
};

/**
 * Whether the root helper has something to upgrade on a node.
 *
 * @param {any} node - A row of `GET /updates`
 * @returns {boolean} True when it has
 */
export const hasSystemPackages = node =>
  (node.report?.system?.packages?.length ?? 0) > 0;

/**
 * The components no node could check, named with their node.
 *
 * @param {any[]} nodes - The rows of `GET /updates`
 * @returns {string[]} Such as `git on mac-mini`
 */
export const uncheckedNames = nodes =>
  nodes.flatMap(node =>
    (node.report?.items ?? [])
      .filter(unchecked)
      .map((/** @type {any} */ item) => `${item.id} on ${node.name}`)
  );

/**
 * What keeps a listing from calling the nodes up to date: components whose
 * latest version could not be told, and nodes not listed whose advisory
 * lookup failed (a listed node warns of its own).
 *
 * @param {any[]} nodes - The rows of `GET /updates`
 * @param {any[]} due - Those listed
 * @returns {string[]} The doubts, one sentence each
 */
const doubtsOf = (nodes, due) => {
  const unknown = uncheckedNames(nodes);
  const failed = nodes
    .filter(node => !due.includes(node) && node.report?.advisories?.error)
    .map(node => node.name);

  return [
    ...(unknown.length > 0
      ? [
          `could not check the latest version of ${unknown.join(', ')} (vespiary updates ls --all says why)`,
        ]
      : []),
    ...(failed.length > 0
      ? [
          `could not check security advisories on ${failed.join(', ')} (vespiary updates ls --security says why)`,
        ]
      : []),
  ];
};

/**
 * Prints the nodes with something to update, or that everything is up to
 * date and since when. A component whose latest version could not be told,
 * or a node whose advisories could not be checked, is named instead, since
 * it may need an update.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any[]} nodes - The rows of `GET /updates`
 * @returns {void}
 */
export const printAvailable = (ctx, nodes) => {
  const due = nodes.filter(
    node =>
      !node.report ||
      node.request ||
      hasSystemPackages(node) ||
      node.report.items.some((/** @type {any} */ item) => listed(item))
  );
  const doubts = doubtsOf(nodes, due);

  for (const node of due) {
    printNode(ctx, node, { all: false });
  }

  if (due.length > 0) {
    for (const doubt of doubts) {
      ctx.out.warn(doubt);
    }

    return;
  }

  const checked = formatTime(
    Math.min(...nodes.map(node => node.report.checkedAt))
  );

  if (doubts.length > 0) {
    ctx.out.warn(
      `nothing to update (checked ${checked}), but ${doubts.join('; ')}`
    );

    return;
  }

  ctx.out.success(
    `everything is up to date (checked ${checked}); vespiary updates ls --all lists every version`
  );
};
