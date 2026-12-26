import { isSecretField } from '../../components/schema-fields.mjs';
import { rowsOfFallbacks } from '../../components/schema-form.mjs';
import { fieldValue, sameValue } from '../../lib/draft-store.mjs';
import { MANAGED_ELSEWHERE } from '../../lib/settings-labels.mjs';
import { useDraftForm } from '../../lib/use-draft-form.mjs';

/** @import { Values } from '../../lib/draft-store.mjs' */

/** @import { Resource, SettingsEntry } from '../../types.d.ts' */

/** @param {any} schema - Input schema
 * @param {Record<string, any>} value - Current section
 * @param {string} section - Section name
 * @param {string} [prefix] - Nested path
 * @returns {Record<string, {secret?: boolean}>} Editable fields */
function fieldsOf(schema, value, section, prefix = '') {
  return Object.assign(
    {},
    ...Object.entries(schema?.properties ?? {}).map(([key, child]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      if (MANAGED_ELSEWHERE[`${section}.${path}`]) {
        return {};
      }
      const node = /** @type {any} */ (child);
      const stored = fieldValue(value, path);
      const text =
        typeof stored === 'string' ||
        node.type === 'string' ||
        node.anyOf?.some(
          (/** @type {any} */ branch) => branch.type === 'string'
        );
      return node.properties
        ? fieldsOf(node, value, section, path)
        : {
            [path]: {
              secret:
                key === 'env' ||
                key === 'extraArgs' ||
                key === 'channels' ||
                Boolean(text && isSecretField(key, stored)),
            },
          };
    })
  );
}

/**
 * Adds the rows the swarm form edits, so that a change of the list elsewhere
 * is noticed like one of any other field.
 * @param {string} section - Settings section
 * @param {any} value - Stored section
 * @returns {Values} Settings with fallback rows prepared for the swarm editor
 */
export const draftValue = (section, value) =>
  section === 'swarm'
    ? { ...value, fallbackRows: rowsOfFallbacks(value) }
    : value;

/** @param {string} section - Settings section
 * @param {any} schema - Section schema
 * @param {Resource<SettingsEntry | undefined>} entry - Shared settings
 * @returns {ReturnType<typeof useDraftForm>} Editable settings and controls for
 * saving or resolving conflicts
 */
export function useSectionDraft(section, schema, entry) {
  const value = entry.data?.value ?? {};
  return useDraftForm({
    key: 'settings',
    entityId: section,
    serverValue: draftValue(section, value),
    revision: entry.data?.version,
    fields: {
      ...fieldsOf(schema, value, section),
      ...(section === 'swarm' ? { fallbackRows: {} } : {}),
    },
  });
}

/**
 * @param {any} value - JSON merge patch node
 * @returns {boolean} Whether the value is a non-null object other than an array
 */
const record = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {Record<string, any>} patch - Updated leaves from the draft
 * @param {Record<string, any>} before - Stored settings
 * @param {Record<string, any>} [values] - Full values when diffing a record
 * @returns {Record<string, any>} Merge patch with deletions */
export function settingsPatch(patch, before, values) {
  const entries = Object.entries(patch).filter(
    ([key, next]) => !sameValue(next, before?.[key])
  );
  const changed = entries.map(([key, next]) => {
    const old = before?.[key];
    return [
      key,
      record(next) ? settingsPatch(next, old, values?.[key]) : (next ?? null),
    ];
  });
  // The caller supplies authoritative records for fields where absent keys
  // mean removal. Omitted section fields have merge-patch semantics.
  const removed =
    values && record(before)
      ? Object.keys(before)
          .filter(key => !Object.hasOwn(values, key))
          .map(key => [key, null])
      : [];
  return Object.fromEntries([...changed, ...removed]);
}

/** @param {Record<string, any>} patch - Draft patch
 * @param {Record<string, any>} before - Stored settings
 * @param {any} schema - Schema at this level
 * @returns {Record<string, any>} Patch including deleted map entries */
export function sectionPatch(patch, before, schema) {
  return Object.fromEntries(
    Object.entries(patch).map(([key, value]) => {
      const node = schema?.properties?.[key];
      if (node?.properties && record(value)) {
        return [key, sectionPatch(value, before?.[key], node)];
      }
      return [
        key,
        record(value)
          ? settingsPatch(value, before?.[key], value)
          : (value ?? null),
      ];
    })
  );
}
