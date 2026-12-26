import { parse as parseYaml } from 'yaml';

import { isPlainObject } from '#config/plain-object.mjs';
import { invalid } from '#core/errors.mjs';

import { parseBoolean } from './values.mjs';

/** @import { Path } from '#core/value-path.mjs' */

const NULL_WORDS = new Set(['null', '~', 'none']);

/**
 * The non-null branch of `anyOf: [X, { type: 'null' }]`.
 *
 * @param {any} node - A JSON Schema node
 * @returns {any} The non-null branch, the node itself, or null for a non-node
 */
const nonNull = node => {
  if (!node || typeof node !== 'object') {
    return null;
  }

  if (Array.isArray(node.anyOf)) {
    const branches = node.anyOf.filter(
      (/** @type {any} */ branch) => branch.type !== 'null'
    );

    if (branches.length === 1) {
      return branches[0];
    }
  }

  return node;
};

/**
 * The child schema node a path segment leads to.
 *
 * @param {any} node - The current node, non-null
 * @param {string | number} key - The segment
 * @returns {any} The child node, or null when the schema does not say
 */
const childNode = (node, key) => {
  if (typeof key === 'number') {
    return node.items ?? null;
  }

  if (node.properties && Object.hasOwn(node.properties, key)) {
    return node.properties[key];
  }

  if (node.type === 'array') {
    return node.items ?? null;
  }

  if (
    node.additionalProperties &&
    typeof node.additionalProperties === 'object'
  ) {
    return node.additionalProperties;
  }

  return null;
};

/**
 * The JSON Schema node at a path (input shape from `GET /settings/schema`).
 *
 * @param {any} schema - The section's schema
 * @param {Path} path - The path inside the section
 * @returns {any} The node, or null when unknown
 */
export const schemaAt = (schema, path) => {
  let node = schema;

  for (const key of path) {
    const current = nonNull(node);

    if (!current) {
      return null;
    }

    node = childNode(current, key);

    if (node === null) {
      return null;
    }
  }

  return node;
};

/**
 * Every JSON type a schema node allows, across `anyOf`, `type` and `enum`.
 *
 * @param {any} node - A JSON Schema node
 * @returns {Set<string>} The type names
 */
const typesOf = node => {
  if (!node || typeof node !== 'object') {
    return new Set();
  }

  const branches = Array.isArray(node.anyOf)
    ? node.anyOf.flatMap((/** @type {any} */ branch) => [...typesOf(branch)])
    : [];
  const declared = [node.type].flat().filter(type => typeof type === 'string');
  const enumerated = Array.isArray(node.enum)
    ? node.enum.map((/** @type {unknown} */ item) =>
        item === null ? 'null' : typeof item
      )
    : [];

  return new Set([...branches, ...declared, ...enumerated]);
};

/**
 * Parses text as YAML (a superset of JSON).
 *
 * @param {string} raw - The text
 * @returns {unknown} The value
 */
const parseStructured = raw => {
  try {
    return parseYaml(raw);
  } catch (error) {
    throw invalid(
      `cannot parse ${JSON.stringify(raw)}: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  }
};

/**
 * Reads a number, checking it is an integer when only integers are allowed.
 *
 * @param {string} raw - The text as given
 * @param {Set<string>} types - The allowed types
 * @returns {number} The number
 */
const coerceNumber = (raw, types) => {
  const trimmed = raw.trim();
  const number = Number(trimmed);

  if (trimmed === '' || !Number.isFinite(number)) {
    throw invalid(`expected a number, got ${JSON.stringify(raw)}`);
  }

  if (
    types.has('integer') &&
    !types.has('number') &&
    !Number.isInteger(number)
  ) {
    throw invalid(`expected an integer, got ${JSON.stringify(raw)}`);
  }

  return number;
};

/**
 * Reads a list: JSON/YAML `[...]`, or comma-separated items typed by the
 * schema's item node.
 *
 * @param {string} raw - The text as given
 * @param {any} main - The node's non-null branch
 * @returns {unknown[]} The list
 */
const coerceList = (raw, main) => {
  const trimmed = raw.trim();

  if (trimmed.startsWith('[')) {
    const parsed = parseStructured(trimmed);

    if (!Array.isArray(parsed)) {
      throw invalid('expected a list');
    }

    return parsed;
  }

  if (trimmed === '') {
    return [];
  }

  const itemNode = main.type === 'array' ? main.items : null;

  return trimmed
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => coerceValue(item, itemNode));
};

/**
 * Reads a mapping as JSON or YAML.
 *
 * @param {string} raw - The text as given
 * @returns {Record<string, unknown>} The mapping
 */
const coerceObject = raw => {
  const parsed = parseStructured(raw);

  if (!isPlainObject(parsed)) {
    throw invalid('expected a mapping (JSON or YAML)');
  }

  return parsed;
};

/**
 * Checks a value against an enum.
 *
 * @param {string} raw - The text as given
 * @param {unknown[]} choices - The allowed values
 * @returns {string} The trimmed value
 */
const coerceEnum = (raw, choices) => {
  const trimmed = raw.trim();

  if (!choices.includes(trimmed)) {
    throw invalid(
      `expected one of ${choices.join(', ')}, got ${JSON.stringify(raw)}`
    );
  }

  return trimmed;
};

/**
 * Converts a command-line string to the type the settings schema expects at
 * that path: booleans (`on`/`off`), integers, numbers, `null` for nullable
 * fields, lists (comma-separated, or JSON/YAML `[...]`), objects (JSON/YAML),
 * enums (checked), plain strings otherwise. Without a schema node the value is
 * read as a YAML scalar or collection.
 *
 * @param {string} raw - The value as given
 * @param {any} node - The schema node at the setting's path
 * @returns {unknown} The typed value
 */
export const coerceValue = (raw, node) => {
  const types = typesOf(node);

  if (types.size === 0) {
    return parseStructured(raw);
  }

  if (types.has('null') && NULL_WORDS.has(raw.trim())) {
    return null;
  }

  const main = nonNull(node) ?? node;

  if (Array.isArray(main.enum)) {
    return coerceEnum(raw, main.enum);
  }

  const text = types.has('string');

  if (types.has('boolean') && !text) {
    return parseBoolean(raw.trim());
  }

  if ((types.has('integer') || types.has('number')) && !text) {
    return coerceNumber(raw, types);
  }

  if (types.has('array')) {
    return coerceList(raw, main);
  }

  return types.has('object') ? coerceObject(raw) : raw;
};
