import { useDraftValue } from './draft-scope.mjs';
import { useSubmit } from './use-submit.mjs';

/** @import { Submission } from '../types.d.ts' */
/** Reset editor history and dirty state only after persistence succeeds.
 * @param {() => Promise<void>} save - Write the document
 * @returns {Submission} The form submission handler and its pending and validation state.
 */
export const useDraftSubmit = save => useSubmit(save, { savesDraft: true });

/**
 * Form state as one object, with a change-handler factory per field, and an
 * update of the whole draft for a change that moves several fields at once.
 *
 * @template {Record<string, unknown>} T
 * @param {T} initial - The starting values
 * @param {string} [slot] - Slot name if the draft survives navigation
 * @returns {[T, <K extends keyof T>(key: K) => (value: T[K]) => void, (change: (current: T) => T) => void]}
 * The values, a factory of field change handlers, and the update
 */
export const useDraft = (initial, slot) => {
  const [draft, setDraft] = useDraftValue(slot, initial);
  /**
   * A change handler for one field.
   *
   * @template {keyof T} K
   * @param {K} key - The field
   * @returns {(value: T[K]) => void} Stores its new value
   */
  const set = key => value =>
    setDraft(current => ({ ...current, [key]: value }));

  return [draft, set, setDraft];
};
