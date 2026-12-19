import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

export const NODE_NAME_MAX = 64;

/**
 * Keeps whole segments when possible, cutting through a single long word
 * only when even the first segment won't fit.
 *
 * @param {string} name - The trimmed name
 * @param {number} limit - Space left before any suffix
 * @returns {string} The shortened name
 */
const shorten = (name, limit) => {
  if (name.length <= limit) {
    return name;
  }

  const boundary = name.slice(0, limit + 1).search(/[ ._-]+[^ ._-]*$/);

  return name.slice(0, boundary > 0 ? boundary : limit);
};

/**
 * Names a node or its token when no host label is available.
 *
 * @returns {string} A short random name
 */
export const randomNodeName = () => `node-${randomBytes(4).toString('hex')}`;

/**
 * Uses only the host label. Defaults allow ASCII letters, digits, dashes,
 * underscores, dots and spaces. Explicit names never pass through here.
 *
 * @param {string} [host] - The machine's hostname
 * @returns {string} A nonempty node name
 */
export const defaultNodeName = (host = hostname()) => {
  const name = host
    .split('.', 1)[0]
    .replaceAll(/[^a-zA-Z0-9 ._-]+/gu, '-')
    .replaceAll(/^[ ._-]+|[ ._-]+$/g, '');

  return name ? shorten(name, NODE_NAME_MAX) : randomNodeName();
};

/**
 * Disambiguates defaults that share a host label or shortened prefix.
 *
 * @param {string} name - The proposed default
 * @param {Set<string>} taken - Registered names in lower case
 * @returns {string} A free name including any numeric suffix
 */
export const availableNodeName = (name, taken) => {
  let candidate = name;

  for (let i = 2; taken.has(candidate.toLowerCase()); i++) {
    const suffix = `-${i}`;

    candidate = shorten(name, NODE_NAME_MAX - suffix.length) + suffix;
  }

  return candidate;
};
