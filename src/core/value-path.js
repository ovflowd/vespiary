/** @typedef {(string | number)[]} Path */

/**
 * @param {unknown} root
 * @param {Path} path
 * @returns {unknown}
 */
export function getAt(root, path) {
  let current = /** @type {any} */ (root);
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = current[key];
  }
  return current;
}

/**
 * Sets a value in place, creating intermediate objects for missing keys.
 * @param {any} root
 * @param {Path} path
 * @param {unknown} value
 */
export function setAt(root, path, value) {
  let current = root;
  for (const [index, key] of path.slice(0, -1).entries()) {
    if (current[key] === undefined || current[key] === null) {
      current[key] = typeof path[index + 1] === "number" ? [] : {};
    }
    current = current[key];
  }
  current[/** @type {string | number} */ (path.at(-1))] = value;
}

/**
 * Deletes a key (or removes an array element) in place.
 * @param {any} root
 * @param {Path} path
 */
export function deleteAt(root, path) {
  const parent = getAt(root, path.slice(0, -1));
  const key = /** @type {string | number} */ (path.at(-1));
  if (Array.isArray(parent) && typeof key === "number") parent.splice(key, 1);
  else if (parent && typeof parent === "object") delete (/** @type {any} */ (parent)[key]);
}
