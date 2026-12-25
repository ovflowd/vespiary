import { compareVersions, piecesOf } from '#web/lib/version-order.mjs';

import { VERSION_IN_TEXT } from './constants.mjs';

/** @import { UpdateItem, UpdateState } from './types.d.ts' */

/**
 * The version number in a `--version` line such as `git version 2.47.3` or
 * `v24.12.0`.
 *
 * @param {string | null | undefined} text - The line
 * @returns {string | null} The version, or null when there is none
 */
export const extractVersion = text =>
  VERSION_IN_TEXT.exec(text ?? '')?.[0] ?? null;

export { compareVersions };
export { hasUpdate, listedUpdate, unchecked } from '#web/lib/update-state.mjs';

/**
 * Whether a version is a prerelease, such as `0.3.0-rc.1`.
 *
 * @param {string | null | undefined} version - The version
 * @returns {boolean} True when it has a prerelease tag
 */
export const isPrerelease = version =>
  version ? piecesOf(version).pre !== null : false;

/**
 * The release line of a version: its numbers without the prerelease tag.
 *
 * @param {string} version - Such as `0.3.0-rc.1`
 * @returns {string} Such as `0.3.0`
 */
export const lineOf = version => piecesOf(version).parts.join('.');

/**
 * Whether an installed version is behind the latest. Package manager versions
 * (epochs, distribution revisions) are only compared for equality, since the
 * manager itself said which one is the candidate.
 *
 * @param {string | null} installed - The installed version
 * @param {string | null} latest - The latest available
 * @param {{ exact?: boolean }} [options] - `exact` for package manager
 * versions
 * @returns {UpdateState} The state
 */
export const stateOf = (installed, latest, options = {}) => {
  if (!installed) {
    return 'missing';
  }

  if (!latest) {
    return 'unknown';
  }

  if (options.exact) {
    return installed === latest ? 'current' : 'outdated';
  }

  return compareVersions(installed, latest) >= 0 ? 'current' : 'outdated';
};

/**
 * Whether a component runs a Vespiary prerelease newer than any release:
 * shown as a pre-release rather than as up to date. Not while a restart is
 * pending: the version running is not the one the state is about.
 *
 * @param {Pick<UpdateItem, 'kind' | 'state' | 'installed' | 'restartPending'>}
 * item - The component
 * @returns {boolean} True for such a prerelease
 */
export const aheadOfRelease = item =>
  item.kind === 'vespiary' &&
  item.state === 'current' &&
  item.restartPending !== true &&
  isPrerelease(item.installed);
