import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

import { invalid } from './errors.mjs';

export const NODE_NAME_MAX = 64;

/** What a node logs when it was registered under another name than configured. */
export const NAME_NOT_GIVEN =
  'this node did not get its configured name, which another node has or which reads like a node id: set another cluster.nodeName';

/** What a name can hold without anybody seeing it, and half a character. */
const UNSEEN =
  /[\u2800\p{Cs}\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** The start of a node id at the start of a word, in a key. */
const READS_LIKE_ID = /(?<![\p{Ll}\p{Lo}\p{N}])n_/u;

/**
 * What two node names share when a person takes them for the same: case,
 * Unicode form, spacing, the kind of dash and characters nobody sees do not
 * tell them apart.
 *
 * @param {string} name - A node's name or id
 * @returns {string} The key
 */
export const nodeNameKey = name =>
  name
    .normalize('NFKC')
    .replaceAll(UNSEEN, '')
    .replaceAll(/[\p{Pd}\u2212]/gu, '-')
    .toUpperCase()
    .toLowerCase()
    .replaceAll(/\s+/gu, ' ')
    .trim();

/**
 * Whether two names look the same to a person.
 *
 * @param {string} one - A node's name or id
 * @param {string} other - Another name or id
 * @returns {boolean} True when they share their key
 */
export const sameNodeName = (one, other) =>
  nodeNameKey(one) === nodeNameKey(other);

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

  return name.slice(0, boundary > 0 ? boundary : limit).replace(/\p{Cs}$/u, '');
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
 * @param {Set<string>} taken - The keys of registered names and ids
 * @returns {string} A free name including any numeric suffix
 */
const availableNodeName = (name, taken) => {
  let candidate = name;

  for (let i = 2; taken.has(nodeNameKey(candidate)); i++) {
    const suffix = `-${i}`;

    candidate = shorten(name, NODE_NAME_MAX - suffix.length) + suffix;
  }

  return candidate;
};

/**
 * The name a node gets when it registers. A satellite sends its own name, so
 * the name never decides alone: one that means another node, or reads like a
 * node id other than its own, is not given. The node still registers, under the
 * name it holds or a free variant, so neither machines with the same host name
 * nor a node that lost its data folder stay out.
 *
 * @param {string} asked - The name the node sends
 * @param {{ id: string, held?: string, fromHost?: boolean, others: { id: string, name: string }[] }}
 * registered - The node's id, the name it holds, whether the asked one is only
 * its host's, and every other node
 * @returns {string} The name to store
 */
export const registeredNodeName = (asked, { id, held, fromHost, others }) => {
  if (held !== undefined && (fromHost || asked === held)) {
    return held;
  }

  const taken = new Set(
    others.flatMap(node => [nodeNameKey(node.id), nodeNameKey(node.name)])
  );
  const seen = asked.replaceAll(UNSEEN, '').trim();
  const key = nodeNameKey(seen);
  const usable =
    key !== '' && (!READS_LIKE_ID.test(key) || key === nodeNameKey(id));

  if (usable && !taken.has(key)) {
    return seen;
  }

  return held ?? availableNodeName(usable ? seen : randomNodeName(), taken);
};

/**
 * A node as an approval names it: the name people know, in quotes since the
 * node chose it, and the id the approval is bound to. A name stored before
 * names were checked can hold characters that hide or reverse text.
 *
 * @param {{ id: string, name: string }} node - The node
 * @returns {string} The quoted name and the id
 */
export const nodeLabel = node =>
  `${JSON.stringify(node.name.replaceAll(UNSEEN, ''))} (${node.id})`;

/**
 * The one node an id or a name means. An id wins over a name. A name that
 * several nodes hold, as rows stored before names were unique can, or that
 * differs from another node's only in case or Unicode form, is refused.
 *
 * @template {{ id: string, name: string }} T
 * @param {T[]} nodes - Every registered node
 * @param {string} ref - The node's id or name
 * @returns {T | undefined} The node, if there is one
 */
export const matchNode = (nodes, ref) => {
  const exact = nodes.find(node => node.id === ref);

  if (exact) {
    return exact;
  }

  const meant = nodes.filter(
    node => sameNodeName(node.name, ref) || sameNodeName(node.id, ref)
  );

  if (meant.length > 1) {
    throw invalid(
      `node name ${JSON.stringify(ref)} could mean ${meant.map(node => node.id).join(' or ')}: use the id, and give one of them another name`
    );
  }

  return meant.find(node => node.name === ref);
};
