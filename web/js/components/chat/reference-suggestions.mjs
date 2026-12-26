import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import {
  referenceLabel,
  referenceQuery,
  referenceText,
  useReferenceSearch,
} from '../../lib/references.mjs';
import { ReferenceMark } from '../reference-chip.mjs';
import { wrapIndex } from '../selection-index.mjs';

/** @import { searchReferences } from '../../lib/references.mjs' */
/** @import {Reference} from '../../lib/references.d.ts' */
/** @import {Markup} from '../../types.d.ts' */

/**
 * Keyboard and async state for inline chat references.
 * @param {string} text - Composer value
 * @param {(text:string)=>void} setText - Update the draft
 * @param {{current:HTMLTextAreaElement|null}} input - Composer field
 * @param {{load?:typeof searchReferences,project?:string}} [options] - Search and scope
 * @returns {{ items: Reference[]; active: number; pick: (item: Reference) => void; onKey: (event: KeyboardEvent) => boolean; onCaret: (event: { type: string; currentTarget: EventTarget | null }) => void }} The items, active, pick and on key.
 */
export const useReferencePicker = (
  text,
  setText,
  input,
  { load, project } = {}
) => {
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, dismiss] = useState(false);
  const query = referenceQuery(text, caret);
  const items = useReferenceSearch(
    dismissed || !query ? null : { ...query.search, project },
    load
  );

  /** @param {Reference} item - Selected suggestion */
  const pick = item => {
    if (!query) {
      return;
    }
    const value = referenceText(item);
    const end = query.start + value.length + 1;
    setText(`${text.slice(0, query.start)}${value} ${text.slice(query.end)}`);
    dismiss(true);
    queueMicrotask(() => {
      input.current?.focus();
      input.current?.setSelectionRange(end, end);
    });
  };

  /**
   * @param {KeyboardEvent} event - Keyboard navigation
   * @returns {boolean} Whether the check passes for keyboard navigation.
   */
  const onKey = event => {
    if (!items.length || event.isComposing || event.shiftKey) {
      return false;
    }
    const key = event.key;
    if (key === 'Escape') {
      dismiss(true);
      event.stopPropagation();
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      setActive(wrapIndex(active, key === 'ArrowDown' ? 1 : -1, items.length));
    } else if (key === 'Enter' || key === 'Tab') {
      pick(items[active] ?? items[0]);
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  };

  /** @param {{type:string,currentTarget:EventTarget|null}} event - Caret or input movement */
  const onCaret = event => {
    const next = /** @type {HTMLTextAreaElement} */ (event.currentTarget)
      .selectionStart;
    setCaret(next);
    if (event.type === 'input' || next !== caret) {
      dismiss(false);
      setActive(0);
    }
  };

  return { items, active, pick, onKey, onCaret };
};

/**
 * Reference alternatives, sharing the command picker's keyboard pattern.
 * @param {{id:string,picker:ReturnType<typeof useReferencePicker>}} props - Active result and selection handler
 * @returns {Markup} Suggestion list
 */
export const ReferenceSuggestions = ({ id, picker }) =>
  html`<ul
    class="chat-commands"
    id=${id}
    role="listbox"
    aria-label="References"
  >
    ${picker.items.map(
      (item, index) =>
        html`<li
          id=${`${id}-${index}`}
          role="option"
          aria-selected=${picker.active === index}
          class=${picker.active === index ? 'active' : undefined}
          onMouseDown=${(/** @type {MouseEvent} */ event) => event.preventDefault()}
          onClick=${() => picker.pick(item)}
        >
          <span><${ReferenceMark} item=${item} /> ${referenceLabel(item)}</span>
          <span class="muted small"
            >${item.roles?.join(', ') || item.title}</span
          >
        </li>`
    )}
  </ul>`;
