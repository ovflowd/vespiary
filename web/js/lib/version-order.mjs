/**
 * The numeric parts and the prerelease tag of a version.
 *
 * @param {string} version - Such as `1.2.3` or `1.2.3-beta.1`
 * @returns {{ parts: number[], pre: string | null }} Its pieces
 */
export const piecesOf = version => {
  const [core = '', ...pre] = version.replaceAll(/^v|\+.*$/g, '').split('-');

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
