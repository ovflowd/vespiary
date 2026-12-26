import { UNSAFE_KEYS } from '#config/constants.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import { invalid } from '#core/errors.mjs';

/** @import { Path } from '#core/value-path.mjs' */

const PATH_PART = /^([^[\]]*)((?:\[\d+\])*)$/;
const INDEX = /\[(\d+)\]/g;
const DIGITS = /^\d+$/;

/**
 * The keys and indexes of one dot-separated part, such as `channels[0]`.
 *
 * @param {string} part - One part of the path text
 * @param {string} text - The whole path, for the error message
 * @returns {Path} The keys and indexes in order
 */
const parsePart = (part, text) => {
  const match = PATH_PART.exec(part);
  const [, key = '', indexes = ''] = match ?? [];

  if (!match || (key === '' && !indexes)) {
    throw invalid(`invalid settings path ${JSON.stringify(text)}`);
  }

  /** @type {Path} */
  const path = [];

  if (key) {
    path.push(DIGITS.test(key) ? Number(key) : key);
  }

  for (const index of indexes.matchAll(INDEX)) {
    path.push(Number(index[1]));
  }

  return path;
};

/**
 * Parses `messaging.channels[0].enabled`,
 * `messaging.channels.telegram.secrets.botToken` or `providers.claude.env.FOO`.
 * Bracketed or purely numeric segments are array indexes; other segments are
 * keys (or channel ids in arrays).
 *
 * @param {string} text - The path as typed
 * @returns {Path} The keys and indexes
 */
export const parsePath = text => {
  if (!text || /^[.[]/.test(text)) {
    throw invalid(`invalid settings path ${JSON.stringify(text)}`);
  }

  const path = text.split('.').flatMap(part => parsePart(part, text));

  if (path.some(key => UNSAFE_KEYS.has(String(key)))) {
    throw invalid('invalid settings path');
  }

  return path;
};

/**
 * A path as people write it, such as `channels[0].enabled`.
 *
 * @param {Path} path - The keys and indexes
 * @returns {string} The path text
 */
export const formatPath = path =>
  path
    .map((key, index) => {
      if (typeof key === 'number') {
        return `[${key}]`;
      }

      return index === 0 ? key : `.${key}`;
    })
    .join('');

/**
 * Resolves one segment inside an array: an index, or the id of an element.
 *
 * @param {unknown[]} array - The array
 * @param {string | number} key - The segment
 * @param {{ resolved: Path, appending: boolean }} options - The path so far,
 * and whether one past the end may be addressed
 * @returns {number} The index
 */
const arrayPosition = (array, key, { resolved, appending }) => {
  const position =
    typeof key === 'number'
      ? key
      : array.findIndex(item => /** @type {any} */ (item)?.id === key);

  if (position !== -1 && position < array.length) {
    return position;
  }

  if (appending && typeof key === 'number' && position === array.length) {
    return array.length;
  }

  throw invalid(`no element ${JSON.stringify(key)} at ${formatPath(resolved)}`);
};

/**
 * Turns id segments inside arrays (`channels.telegram`) into indexes, so the
 * path addresses real positions.
 *
 * @param {unknown} root - The value the path starts at
 * @param {Path} path - The parsed path
 * @param {{ create?: boolean }} [options] - Allow the last segment (or a
 * record key) not to exist yet
 * @returns {Path} The path with indexes only
 */
export const resolvePath = (root, path, options = {}) => {
  /** @type {Path} */
  const resolved = [];
  /** @type {any} */
  let current = root;

  for (const [index, key] of path.entries()) {
    const last = index === path.length - 1;

    if (Array.isArray(current)) {
      const position = arrayPosition(current, key, {
        resolved,
        appending: last && Boolean(options.create),
      });

      resolved.push(position);
      current = current[position];
    } else if (isPlainObject(current)) {
      const name = String(key);
      const creatable = options.create && (last || current[name] === undefined);

      if (!Object.hasOwn(current, name) && !creatable) {
        throw invalid(
          `no key ${JSON.stringify(name)} at ${formatPath(resolved) || '(root)'}`
        );
      }

      resolved.push(name);
      current = current[name];
    } else if (current === undefined && options.create) {
      resolved.push(key);
    } else {
      throw invalid(`${formatPath(resolved)} is not an object or a list`);
    }
  }

  return resolved;
};
