import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { UNSAFE_KEYS } from './constants.mjs';
import { isPlainObject } from './plain-object.mjs';

export { isPlainObject };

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

/** @param {z.core.$ZodType} [schema] - Schema of the merged value */
function unwrapSettingsSchema(schema) {
  if (
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable
  ) {
    return unwrapSettingsSchema(schema.unwrap());
  }
  return schema;
}

/**
 * RFC 7396-style merge: objects merge recursively, arrays and scalars
 * replace. For records with non-nullable values, null removes an entry.
 * Keys that could reach a prototype are ignored.
 *
 * @param {unknown} target - The current value
 * @param {unknown} patch - The changes
 * @param {z.core.$ZodType} [schema] - Schema of the merged value
 * @returns {unknown} A new merged value; neither input is modified
 */
export const mergePatch = (target, patch, schema) => {
  if (!isPlainObject(patch)) {
    return structuredClone(patch);
  }

  /** @type {Record<string, unknown>} */
  const base = isPlainObject(target) ? { ...target } : {};

  const shape = unwrapSettingsSchema(schema);
  const mapValue = shape instanceof z.ZodRecord ? shape.valueType : undefined;
  const nullableEntries = mapValue && z.safeParse(mapValue, null).success;

  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key)) {
      continue;
    }

    if (value === null && mapValue && !nullableEntries) {
      delete base[key];
      continue;
    }

    const child = shape instanceof z.ZodObject ? shape.shape[key] : mapValue;
    base[key] = mergePatch(base[key], value, child);
  }

  return base;
};
