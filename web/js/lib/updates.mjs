import { advisoriesOf, hasFixableAdvisories } from './advisories.mjs';

/**
 * Whether a component has something to do: a newer version, or one already
 * on disk that waits for a restart. `hasUpdate` in `src/updates/versions.mjs`
 * says the same for the CLI.
 *
 * @param {{ state: string, restartPending?: boolean }} item - The component
 * @returns {boolean} True when it can be updated
 */
export const hasUpdate = item =>
  item.state === 'outdated' || item.restartPending === true;

/**
 * Whether a component counts as an update: something to update, or a tool
 * Vespiary needs that is not installed. A missing agent CLI is a choice and
 * stays in the node's Info. `listedUpdate` in `src/updates/versions.mjs` says
 * the same for the CLI.
 *
 * @param {{ kind: string, state: string, restartPending?: boolean }} item - The
 * component
 * @returns {boolean} True when it is listed
 */
const listedUpdate = item =>
  hasUpdate(item) || (item.state === 'missing' && item.kind === 'system');

/**
 * Whether a component's latest version could not be told, so it may be out
 * of date: its lookup failed, or it was installed in a way Vespiary cannot
 * follow. A system tool of a container image is not: the image's update
 * brings it. `unchecked` in `src/updates/versions.mjs` says the same.
 *
 * @param {{ kind: string, state: string, install?: string }} item - The
 * component
 * @returns {boolean} True when its latest is unknown
 */
export const unchecked = item =>
  item.state === 'unknown' &&
  !(item.kind === 'system' && item.install === 'image');

/**
 * Whether a component is Vespiary running a prerelease newer than every
 * release, which is shown as a pre-release rather than as up to date. Not
 * while a restart is pending: what runs is not what the state is about.
 *
 * @param {{ kind: string, state: string, installed: string | null, restartPending?: boolean }}
 * item - The component
 * @returns {boolean} True for such a prerelease
 */
export const aheadOfRelease = item =>
  item.kind === 'vespiary' &&
  item.state === 'current' &&
  item.restartPending !== true &&
  /^v?\d+(?:\.\d+)*-/.test(item.installed ?? '');

/**
 * The updates of a node, as the Nodes page counts them.
 *
 * @param {any} node - A row of GET /updates
 * @returns {any[]} The components, empty before its first check
 */
export const availableUpdates = node =>
  (node?.report?.items ?? []).filter(listedUpdate);

/**
 * @param {any} item - The component
 * @returns {boolean} True when the Updates page lists it
 */
const onUpdatesPage = item =>
  listedUpdate(item) || item.state === 'waiting' || hasFixableAdvisories(item);

/**
 * The components of a node the Updates page lists: its updates, and those
 * with a security advisory a newer version fixes even when up to date.
 *
 * @param {any} node - A row of GET /updates
 * @returns {any[]} The components, empty before its first check
 */
export const listedItems = node =>
  (node?.report?.items ?? []).filter(onUpdatesPage);

/**
 * Whether a component's row links its release notes: every one the Updates
 * page lists, also under its security filter.
 *
 * @param {any} item - The component
 * @returns {boolean} True when it does
 */
export const hasReleaseNotes = item =>
  onUpdatesPage(item) || advisoriesOf(item).length > 0;

/**
 * The components of a node whose latest version could not be told.
 *
 * @param {any} node - A row of GET /updates
 * @returns {any[]} The components, empty before its first check
 */
export const uncheckedItems = node =>
  (node?.report?.items ?? []).filter(unchecked);

/** The target of an upgrade of a node's system packages. */
export const SYSTEM_PACKAGES_TARGET = 'system:packages';

/** The target of a Node.js update through a node's root helper. */
export const SYSTEM_NODE_TARGET = 'system:node';

/**
 * Whether apt has newer versions of system packages Vespiary may upgrade on
 * a node.
 *
 * @param {any} node - A row of GET /updates
 * @returns {boolean} True when it has
 */
export const hasSystemPackages = node =>
  (node?.report?.system?.packages?.length ?? 0) > 0;

/**
 * Whether a node needs a look on the Updates page: something to update, an
 * update under way, or no check yet.
 *
 * @param {any} node - A row of GET /updates
 * @returns {boolean} True when it does
 */
export const needsUpdate = node =>
  !node.report ||
  Boolean(node.request) ||
  listedItems(node).length > 0 ||
  hasSystemPackages(node);

export const INSTALL_HELPER = 'sudo vespiary install system-updates';
