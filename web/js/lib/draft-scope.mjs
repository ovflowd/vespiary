import { signal } from '@preact/signals';
import { createContext } from 'preact';
import { useContext, useState } from 'preact/hooks';

import { html } from './html.mjs';

/** @import { Signal } from '@preact/signals' */
/** @import { Markup } from '../types.d.ts' */

/** @typedef {Map<string, Signal<any>>} DraftFields */

/** @typedef {{ fields: Signal<DraftFields>, saved?: () => void }} DraftContext */
const draftScope = createContext(/** @type {DraftContext | null} */ (null));

/**
 * A slot in the surrounding draft, or local state when rendered on its own.
 * @template T
 * @param {string | undefined} key - Field name within the current scope
 * @param {() => T} initial - Starting value
 * @returns {Signal<T>} The field
 */
export const useDraftSlot = (key, initial) => {
  const parent = useContext(draftScope)?.fields;
  const [local] = useState(() =>
    parent && key !== undefined ? null : signal(initial())
  );
  const fields = parent?.value;
  if (!fields || key === undefined) {
    return /** @type {Signal<T>} */ (local);
  }
  if (!fields.has(key)) {
    fields.set(key, signal(initial()));
  }
  return /** @type {Signal<T>} */ (fields.get(key));
};

/**
 * Keeps a form's state with its signed-in dashboard, across route unmounts.
 * A nested scope can be cleared independently when leaving an import step.
 * @param {{ name: string, children: Markup, part?: boolean }} props - Scope name and content
 * @returns {Markup} The scope
 */
export const DraftScope = ({ name, children, part = false }) => {
  const parent = useContext(draftScope);
  const fields = useDraftSlot(
    name,
    () => /** @type {DraftFields} */ (new Map())
  );
  return html`<${draftScope.Provider}
    value=${{
      fields,
      saved: part
        ? parent?.saved
        : () => {
            fields.value = new Map();
          },
    }}
    >${children}<//
  >`;
};

/**
 * Clears the current form after cancellation or a successful save.
 * @param {boolean} [saved] - Clear the whole flow after success
 * @returns {() => void} The reset
 */
export const useClearDraft = (saved = false) => {
  const scope = useContext(draftScope);
  if (saved && scope?.saved) {
    return scope.saved;
  }
  return () => {
    if (scope) {
      scope.fields.value = new Map();
    }
  };
};

/**
 * Discards the current part of a draft when the user explicitly backs out.
 * @param {() => void} close - Exit handler
 * @returns {() => void} The cancel handler
 */
export const useDiscardDraft = close => {
  const clear = useClearDraft();
  return () => {
    clear();
    close();
  };
};

/**
 * State for a single field in a retained form.
 * @template T
 * @param {string | undefined} key - Field name within the current scope
 * @param {T} initial - Starting value
 * @returns {[T, (value: T | ((current: T) => T)) => void]} Value and setter
 */
export const useDraftValue = (key, initial) => {
  const slot = useDraftSlot(key, () => initial);
  return [
    slot.value,
    value => {
      slot.value =
        typeof value === 'function'
          ? /** @type {(current: T) => T} */ (value)(slot.peek())
          : value;
    },
  ];
};
