import { VERSION_IN_TEXT } from './constants.mjs';

/** @import { UpdateState } from './types.d.ts' */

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

  return left.pre < right.pre ? -1 : 1;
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
