import { isDeepStrictEqual } from 'node:util';

/**
 * Whether two values would be stored as the same JSON document: members
 * JSON leaves out (undefined, functions) do not count, key order does not
 * either.
 *
 * @param {unknown} left - One value
 * @param {unknown} right - The other
 * @returns {boolean} True when their JSON documents are equal
 */
export const sameJson = (left, right) => {
  const leftJson = JSON.stringify(left);
  const rightJson = JSON.stringify(right);

  if (leftJson === undefined || rightJson === undefined) {
    return leftJson === rightJson;
  }

  return isDeepStrictEqual(JSON.parse(leftJson), JSON.parse(rightJson));
};
