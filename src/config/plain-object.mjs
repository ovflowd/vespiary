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
