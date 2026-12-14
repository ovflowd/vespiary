import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** @param {string} path relative to the repository root */
export async function readText(path) {
  const text = await readFile(join(ROOT, path), "utf8");
  return text;
}

/**
 * A systemd unit's directives, name → values in order; comments and section headers are left out.
 * @param {string} text
 */
export function directives(text) {
  /** @type {Map<string, string[]>} */
  const map = new Map();
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Za-z]+)=(.*)$/.exec(line);
    if (!match) continue;
    const key = /** @type {string} */ (match[1]);
    map.set(key, [...(map.get(key) ?? []), /** @type {string} */ (match[2])]);
  }
  return map;
}

/**
 * Parses with YAML merge keys (`<<: *anchor`) resolved, as Compose does.
 * @param {string} path relative to the repository root
 * @returns {Promise<any>}
 */
export async function readYaml(path) {
  const text = await readText(path);
  return parse(text, { merge: true });
}

/**
 * Files under `dir` (relative to the root) whose name passes `filter`, as root-relative paths, sorted.
 * @param {string} dir
 * @param {(name: string) => boolean} filter
 * @returns {Promise<string[]>}
 */
export async function listFiles(dir, filter) {
  const entries = await readdir(join(ROOT, dir), { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && filter(entry.name))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
    .toSorted();
}

/**
 * The subset of JSON Schema the chart's values.schema.json uses: type, enum, pattern, minLength, minimum, maximum,
 * properties, additionalProperties: false and items. Returns the problems, empty when `value` matches.
 * @param {any} schema
 * @param {unknown} value
 * @param {string} [path]
 * @returns {string[]}
 */
export function validateSchema(schema, value, path = "") {
  const at = path || "/";
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((/** @type {string} */ type) => matchesType(type, value))) {
      return [`${at}: expected ${types.join(" or ")}`];
    }
  }
  /** @type {string[]} */
  const problems = [];
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${at}: not one of ${schema.enum.join(", ")}`);
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) problems.push(`${at}: does not match the pattern`);
    if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${at}: too short`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at}: above ${schema.maximum}`);
  }
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childSchema = schema.properties?.[key];
      if (childSchema) problems.push(...validateSchema(childSchema, child, `${path}/${key}`));
      else if (schema.additionalProperties === false) problems.push(`${path}/${key}: not allowed`);
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => problems.push(...validateSchema(schema.items, item, `${path}/${index}`)));
  }
  return problems;
}

/**
 * @param {string} type
 * @param {unknown} value
 */
function matchesType(type, value) {
  switch (type) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "integer":
      return Number.isInteger(value);
    case "null":
      return value === null;
    default:
      return typeof value === type;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
