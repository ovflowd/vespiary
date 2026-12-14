import { isDeepStrictEqual } from 'node:util';

import { UNSAFE_KEYS } from './constants.mjs';

/**
 * Whether a value is a plain object (an object literal or a null-prototype
 * object), as opposed to an array, a class instance or a primitive.
 *
 * @param {unknown} value - The value to test
 * @returns {value is Record<string, unknown>} True for a plain object
 */
export const isPlainObject = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const proto = Object.getPrototypeOf(value);

  return proto === Object.prototype || proto === null;
};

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

/**
 * RFC 7396-style merge: objects merge recursively, arrays and scalars
 * replace, `null` sets null. Keys that could reach a prototype are ignored.
 *
 * @param {unknown} target - The current value
 * @param {unknown} patch - The changes
 * @returns {unknown} A new merged value; neither input is modified
 */
export const mergePatch = (target, patch) => {
  if (!isPlainObject(patch)) {
    return structuredClone(patch);
  }

  /** @type {Record<string, unknown>} */
  const base = isPlainObject(target) ? { ...target } : {};

  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key)) {
      continue;
    }

    base[key] = isPlainObject(value)
      ? mergePatch(base[key], value)
      : structuredClone(value);
  }

  return base;
};
