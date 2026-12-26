import { z } from 'zod';

import { UNSAFE_KEYS } from './constants.mjs';
import { isPlainObject } from './plain-object.mjs';

/**
 * @param {z.core.$ZodType} [schema] - Schema of the merged value
 * @returns {z.core.$ZodType | undefined}
 * The underlying settings schema, if one was supplied.
 */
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
