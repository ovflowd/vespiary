import { InvalidArgumentError } from "commander";
import { parse as parseYaml } from "yaml";

import { isPlainObject, PROVIDER_IDS } from "../config/settings.js";
import { invalid } from "../core/errors.js";

/** @import { Path } from '../core/value-path.js' */

/**
 * `claude`, `claude:opus`, `opencode:anthropic/claude-sonnet-4` → provider + model (split at the first colon).
 * @param {string} value
 * @returns {{ provider: typeof PROVIDER_IDS[number], model: string | null }}
 */
export function parseProviderSpec(value) {
  const colon = value.indexOf(":");
  const provider = colon === -1 ? value : value.slice(0, colon);
  const model = colon === -1 ? null : value.slice(colon + 1).trim() || null;
  if (!(/** @type {readonly string[]} */ (PROVIDER_IDS).includes(provider))) {
    throw new InvalidArgumentError(`unknown provider ${provider} (one of ${PROVIDER_IDS.join(", ")})`);
  }
  return { provider: /** @type {typeof PROVIDER_IDS[number]} */ (provider), model };
}

/** @param {string} value */
export function parseBoolean(value) {
  const lower = value.trim().toLowerCase();
  if (["true", "yes", "on", "1", "enable", "enabled"].includes(lower)) return true;
  if (["false", "no", "off", "0", "disable", "disabled"].includes(lower)) return false;
  throw invalid(`expected a boolean (true/false, on/off, yes/no), got ${JSON.stringify(value)}`);
}

/**
 * `messaging.channels[0].enabled`, `messaging.channels.telegram.secrets.botToken`, `providers.claude.env.FOO`.
 * Bracketed or purely numeric segments are array indexes; other segments are keys (or channel ids in arrays).
 * @param {string} text
 * @returns {Path}
 */
export function parsePath(text) {
  if (!text || /^[.[]/.test(text)) throw invalid(`invalid settings path ${JSON.stringify(text)}`);
  /** @type {Path} */
  const path = [];
  for (const part of text.split(".")) {
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!match || (match[1] === "" && !match[2])) throw invalid(`invalid settings path ${JSON.stringify(text)}`);
    if (match[1]) path.push(/^\d+$/.test(match[1]) ? Number(match[1]) : match[1]);
    for (const index of /** @type {string} */ (match[2]).matchAll(/\[(\d+)\]/g)) path.push(Number(index[1]));
  }
  for (const key of path) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw invalid("invalid settings path");
  }
  return path;
}

/**
 * Turns id segments inside arrays (`channels.telegram`) into indexes, so the path addresses real positions.
 * @param {unknown} root
 * @param {Path} path
 * @param {{ create?: boolean }} [options]  allow the last segment (or a record key) not to exist yet
 * @returns {Path}
 */
export function resolvePath(root, path, options = {}) {
  /** @type {Path} */
  const resolved = [];
  let current = root;
  path.forEach((key, index) => {
    const last = index === path.length - 1;
    if (Array.isArray(current)) {
      let position = typeof key === "number" ? key : current.findIndex((item) => item?.id === key);
      if (position === -1 || position >= current.length) {
        if (!(last && options.create && typeof key === "number" && position === current.length)) {
          throw invalid(`no element ${JSON.stringify(key)} at ${formatPath(resolved)}`);
        }
        position = current.length;
      }
      resolved.push(position);
      current = current[position];
      return;
    }
    if (isPlainObject(current)) {
      const name = String(key);
      if (!Object.hasOwn(current, name) && !(options.create && (last || current[name] === undefined))) {
        throw invalid(`no key ${JSON.stringify(name)} at ${formatPath(resolved) || "(root)"}`);
      }
      resolved.push(name);
      current = current[name];
      return;
    }
    if (current === undefined && options.create) {
      resolved.push(key);
      return;
    }
    throw invalid(`${formatPath(resolved)} is not an object or a list`);
  });
  return resolved;
}

/** @param {Path} path */
export function formatPath(path) {
  return path.map((key, index) => (typeof key === "number" ? `[${key}]` : index === 0 ? key : `.${key}`)).join("");
}

/**
 * The JSON Schema node at a path (input shape from `GET /settings/schema`), or null when unknown.
 * @param {any} schema
 * @param {Path} path
 * @returns {any}
 */
export function schemaAt(schema, path) {
  let node = schema;
  for (const key of path) {
    node = nonNull(node);
    if (!node) return null;
    if (typeof key === "number") node = node.items ?? null;
    else if (node.properties && Object.hasOwn(node.properties, key)) node = node.properties[key];
    else if (node.type === "array") node = node.items ?? null;
    else if (node.additionalProperties && typeof node.additionalProperties === "object") {
      node = node.additionalProperties;
    } else return null;
  }
  return node;
}

/**
 * The non-null branch of `anyOf: [X, { type: 'null' }]`.
 * @param {any} node
 */
function nonNull(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node.anyOf)) {
    const branches = node.anyOf.filter((/** @type {any} */ branch) => branch.type !== "null");
    if (branches.length === 1) return branches[0];
  }
  return node;
}

/**
 * @param {any} node
 * @returns {Set<string>}
 */
function typesOf(node) {
  /** @type {Set<string>} */
  const types = new Set();
  if (!node || typeof node !== "object") return types;
  if (Array.isArray(node.anyOf)) for (const branch of node.anyOf) for (const type of typesOf(branch)) types.add(type);
  if (typeof node.type === "string") types.add(node.type);
  if (Array.isArray(node.type)) for (const type of node.type) types.add(type);
  if (Array.isArray(node.enum)) for (const item of node.enum) types.add(item === null ? "null" : typeof item);
  return types;
}

/**
 * @param {string} raw
 */
function parseStructured(raw) {
  try {
    return parseYaml(raw);
  } catch (error) {
    throw invalid(`cannot parse ${JSON.stringify(raw)}: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * Converts a command-line string to the type the settings schema expects at that path: booleans (`on`/`off`),
 * integers, numbers, `null` for nullable fields, lists (comma-separated, or JSON/YAML `[...]`), objects (JSON/YAML),
 * enums (checked), plain strings otherwise. Without a schema node the value is read as YAML scalar/collection.
 * @param {string} raw
 * @param {any} node
 * @returns {unknown}
 */
export function coerceValue(raw, node) {
  if (!node) return parseStructured(raw);
  const types = typesOf(node);
  if (types.size === 0) return parseStructured(raw);
  const trimmed = raw.trim();
  if (types.has("null") && (trimmed === "null" || trimmed === "~" || trimmed === "none")) return null;
  const main = nonNull(node) ?? node;
  if (Array.isArray(main.enum)) {
    if (!main.enum.includes(trimmed)) {
      throw invalid(`expected one of ${main.enum.join(", ")}, got ${JSON.stringify(raw)}`);
    }
    return trimmed;
  }
  if (types.has("boolean") && !types.has("string")) return parseBoolean(trimmed);
  if ((types.has("integer") || types.has("number")) && !types.has("string")) {
    const number = Number(trimmed);
    if (trimmed === "" || !Number.isFinite(number)) throw invalid(`expected a number, got ${JSON.stringify(raw)}`);
    if (types.has("integer") && !types.has("number") && !Number.isInteger(number)) {
      throw invalid(`expected an integer, got ${JSON.stringify(raw)}`);
    }
    return number;
  }
  if (types.has("array")) {
    if (trimmed.startsWith("[")) {
      const parsed = parseStructured(trimmed);
      if (!Array.isArray(parsed)) throw invalid("expected a list");
      return parsed;
    }
    const itemNode = main.type === "array" ? main.items : null;
    return trimmed === ""
      ? []
      : trimmed
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => coerceValue(item, itemNode));
  }
  if (types.has("object")) {
    const parsed = parseStructured(raw);
    if (!isPlainObject(parsed)) throw invalid("expected a mapping (JSON or YAML)");
    return parsed;
  }
  return raw;
}

const DURATION_UNITS = /** @type {Record<string, number>} */ ({ s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 });

/**
 * `90`, `90s`, `15m`, `12h`, `30d`, `2w` → seconds (commander argParser).
 * @param {string} value
 */
export function parseDurationSec(value) {
  const match = /^(\d+)([smhdw]?)$/.exec(value.trim());
  if (!match) throw new InvalidArgumentError("expected a duration such as 3600, 15m, 12h, 30d or 2w");
  return Number(match[1]) * /** @type {number} */ (DURATION_UNITS[match[2] || "s"]);
}
