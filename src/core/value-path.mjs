/** @typedef {(string | number)[]} Path */

/**
 * Reads the value at a path of keys and array indexes.
 *
 * @param {unknown} root - The object to read from
 * @param {Path} path - Keys and indexes from the root
 * @returns {unknown} The value, or undefined when the path leaves the object
 */
export const getAt = (root, path) => {
  let current = /** @type {any} */ (root);

  for (const key of path) {
    if (current === null || typeof current !== 'object') {
      return undefined;
    }

    current = current[key];
  }

  return current;
};

/**
 * Sets a value in place, creating intermediate objects (or arrays, before a
 * numeric key) for missing keys.
 *
 * @param {any} root - The object to change
 * @param {Path} path - Keys and indexes from the root
 * @param {unknown} value - The value to store
 * @returns {void}
 */
export const setAt = (root, path, value) => {
  let current = root;

  for (const [index, key] of path.slice(0, -1).entries()) {
    current[key] ??= typeof path[index + 1] === 'number' ? [] : {};
    current = current[key];
  }

  current[/** @type {string | number} */ (path.at(-1))] = value;
};

/**
 * Deletes a key (or removes an array element) in place.
 *
 * @param {any} root - The object to change
 * @param {Path} path - Keys and indexes from the root
 * @returns {void}
 */
export const deleteAt = (root, path) => {
  const parent = getAt(root, path.slice(0, -1));
  const key = /** @type {string | number} */ (path.at(-1));

  if (Array.isArray(parent) && typeof key === 'number') {
    parent.splice(key, 1);

    return;
  }

  if (parent && typeof parent === 'object') {
    delete (/** @type {any} */ (parent)[key]);
  }
};
