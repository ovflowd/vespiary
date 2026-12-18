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

/**
 * The numeric parts and the prerelease tag of a version.
 *
 * @param {string} version - Such as `1.2.3` or `1.2.3-beta.1`
 * @returns {{ parts: number[], pre: string | null }} Its pieces
 */
const piecesOf = version => {
  const [core = '', ...pre] = version.replace(/^v/, '').split('-');

  return {
    parts: core.split('.').map(part => Number.parseInt(part, 10) || 0),
    pre: pre.length ? pre.join('-') : null,
  };
};

/**
 * Orders two prerelease tags as semver does: identifier by identifier,
 * numbers as numbers (`rc.2` before `rc.10`) and before words, and a tag
 * that ran out first is the older one.
 *
 * @param {string} a - One tag, such as `rc.2`
 * @param {string} b - The other
 * @returns {number} Negative when a is older, 0 when equal, positive when newer
 */
const comparePre = (a, b) => {
  const left = a.split('.');
  const right = b.split('.');

  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const x = /** @type {string} */ (left[index]);
    const y = /** @type {string} */ (right[index]);
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);

    if (xNumber && yNumber && Number(x) !== Number(y)) {
      return Number(x) - Number(y);
    }

    if (xNumber !== yNumber) {
      return xNumber ? -1 : 1;
    }

    if (x !== y) {
      return x < y ? -1 : 1;
    }
  }

  return left.length - right.length;
};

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
 * Orders two versions, semver style: numeric parts first, and a prerelease
 * before its release.
 *
 * @param {string} a - One version
 * @param {string} b - The other
 * @returns {number} Negative when a is older, 0 when equal, positive when newer
 */
export const compareVersions = (a, b) => {
  const left = piecesOf(a);
  const right = piecesOf(b);
  const length = Math.max(left.parts.length, right.parts.length);

  for (let index = 0; index < length; index += 1) {
    const diff = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);

    if (diff !== 0) {
      return diff;
    }
  }

  if (left.pre === right.pre) {
    return 0;
  }

  if (left.pre === null) {
    return 1;
  }

  if (right.pre === null) {
    return -1;
  }

  return comparePre(left.pre, right.pre);
};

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
 * Whether a component has something to do: a newer version, or one already
 * on disk that waits for a restart. What the Updates page and `updates ls`
 * list by default; the dashboard's `hasUpdate` in `web/js/lib/updates.mjs`
 * says the same.
 *
 * @param {Pick<UpdateItem, 'state' | 'restartPending'>} item - The component
 * @returns {boolean} True when it can be updated
 */
export const hasUpdate = item =>
  item.state === 'outdated' || item.restartPending === true;

/**
 * Whether the updates views list a component: something to update, or a tool
 * Vespiary needs that is not installed. An optional tool that is missing is
 * not reported at all, and a missing agent CLI is a choice, so both stay in
 * the node's full list only. The dashboard's `listedUpdate` says the same.
 *
 * @param {Pick<UpdateItem, 'kind' | 'state' | 'restartPending'>} item - The
 * component
 * @returns {boolean} True when it is listed
 */
export const listedUpdate = item =>
  hasUpdate(item) || (item.state === 'missing' && item.kind === 'system');

/**
 * Whether a component's latest version could not be told: its lookup failed,
 * or it was installed in a way Vespiary cannot follow. A system tool of a
 * container image is not: the image's own update brings it. Such a component
 * may be out of date, so its node is never called up to date.
 *
 * @param {Pick<UpdateItem, 'kind' | 'state' | 'install'>} item - The
 * component
 * @returns {boolean} True when its latest is unknown
 */
export const unchecked = item =>
  item.state === 'unknown' &&
  !(item.kind === 'system' && item.install === 'image');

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
