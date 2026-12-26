import { useEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { Field } from './fields/field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * An option of a SearchPicker: an id unique in the list, and whether it can
 * be picked. Anything else is the caller's, for `renderOption`.
 *
 * @typedef {{ id: string, disabled?: boolean }} PickerOption
 */

/**
 * @template {PickerOption} T
 * @typedef {object} SearchPickerProps
 * @property {string} label - The search box's visible label
 * @property {string} query - What is typed
 * @property {(query: string) => void} onQuery - Receives every edit
 * @property {T[]} options - What the search matches, in order
 * @property {(option: T) => Markup} renderOption - An option's content: text,
 * icons and badges, nothing focusable
 * @property {(option: T) => void} onPick - Enter on the active option, or a
 * click on any
 * @property {string} listLabel - The list's accessible name
 * @property {string} [placeholder] - Placeholder of the search box
 * @property {Markup} [hint] - Help below the search box
 * @property {Markup} [footer] - Continuation after the listbox
 * @property {Markup} [empty] - Shown instead of the list when nothing matches
 * @property {boolean} [autofocus] - Focuses the search box once shown
 * @property {Markup} [children] - What goes between the box and the list,
 * such as chips that narrow it
 */

/**
 * Where an arrow key moves the active option: to the next or previous one
 * that can be picked, staying put at either end.
 *
 * @param {string} key - The pressed key
 * @param {number} index - The active option, -1 for none
 * @param {{ disabled?: boolean }[]} options - The options
 * @returns {number | null} The option to make active, or null for keys that
 * do not move
 */
export const moveActive = (key, index, options) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[key];

  if (!step) {
    return null;
  }

  for (let next = index + step; next >= 0 && next < options.length;) {
    if (!options[next]?.disabled) {
      return next;
    }

    next += step;
  }

  return index;
};

/**
 * The active option: the one with the remembered id while it is still listed,
 * else the first that can be picked.
 *
 * @param {PickerOption[]} options - The options
 * @param {string | null} id - The remembered id
 * @returns {number} Its index, -1 when none can be picked
 */
export const activeIndex = (options, id) => {
  const kept = options.findIndex(option => option.id === id);

  return kept >= 0 && !options[kept]?.disabled
    ? kept
    : options.findIndex(option => !option.disabled);
};

/**
 * The listbox: each option's element id is the list's id and its index, the
 * active one selected. A click picks any option that can be picked.
 *
 * @template {PickerOption} T
 * @param
 * {{ id: string, label: string, options: T[], index: number, render: (option: T) => Markup, onPick: (option: T) => void }}
 * props - The list's id and name, the options, the active one, how to render
 * one and what picking does
 * @returns {Markup} The list
 */
const OptionList = ({ id, label, options, index, render, onPick }) =>
  html`<ul class="picker-options" role="listbox" id=${id} aria-label=${label}>
    ${options.map(
      (option, at) =>
        html`<li
          role="option"
          id=${`${id}-${at}`}
          class=${classes('picker-option', at === index && 'active')}
          aria-selected=${at === index ? 'true' : 'false'}
          aria-disabled=${option.disabled ? 'true' : undefined}
          onClick=${() => !option.disabled && onPick(option)}
        >
          ${render(option)}
        </li>`
    )}
  </ul>`;

/**
 * The active option and the keys that move or pick it: the arrow keys move
 * it, Enter picks it, and Escape clears what is typed.
 *
 * @template {PickerOption} T
 * @param {SearchPickerProps<T>} props - The picker's props
 * @param {string} listId - The listbox's id, which prefixes its options'
 * @returns {{ index: number, onKeyDown: (event: KeyboardEvent) => void }}
 * The active option's index, and the search box's key handler
 */
const useActiveOption = ({ query, onQuery, options, onPick }, listId) => {
  const [activeId, setActiveId] = useState(/** @type {string | null} */ (null));
  const index = activeIndex(options, activeId);

  /** @param {KeyboardEvent} event - A key pressed in the search box */
  const onKeyDown = event => {
    // An input method still composing (Chinese, Japanese, Korean) owns
    // Enter and the arrows until it commits.
    if (event.isComposing) {
      return;
    }

    const active = options[index];

    if (event.key === 'Enter') {
      event.preventDefault();
      if (active) {
        onPick(active);
      }

      return;
    }

    if (event.key === 'Escape' && query) {
      event.preventDefault();
      onQuery('');

      return;
    }

    const next = moveActive(event.key, index, options);
    const option = next === null ? undefined : options[next];
    if (!option) {
      return;
    }

    event.preventDefault();
    setActiveId(option.id);
    document
      .getElementById(`${listId}-${next}`)
      ?.scrollIntoView({ block: 'nearest' });
  };

  return { index, onKeyDown };
};

/**
 * A search box over a list of options, as a combobox and its listbox:
 * typing filters (the caller filters), the arrow keys move the active option
 * while focus stays in the box, Enter picks it, and Escape clears what is
 * typed before it would close a dialog. Screen readers follow the active
 * option through `aria-activedescendant`.
 *
 * @template {PickerOption} T
 * @param {SearchPickerProps<T>} props - The box, the options and what picking
 * does
 * @returns {Markup} The search box and the list
 */
export const SearchPicker = props => {
  const listId = usePrefixedId('options');
  const input = useRef(/** @type {HTMLInputElement | null} */ (null));
  const { index, onKeyDown } = useActiveOption(props, listId);
  const listed = props.options.length > 0;

  useEffect(() => {
    if (props.autofocus) {
      input.current?.focus();
    }
  }, []);

  return html`<div class="search-picker">
    <${Field} label=${props.label} hint=${props.hint}>
      ${(/** @type {Record<string, any>} */ wiring) =>
        html`<input
          ...${wiring}
          ref=${input}
          type="text"
          role="combobox"
          autocomplete="off"
          spellcheck=${false}
          aria-autocomplete="list"
          aria-expanded=${listed ? 'true' : 'false'}
          aria-controls=${listed ? listId : undefined}
          aria-activedescendant=${index >= 0 ? `${listId}-${index}` : undefined}
          placeholder=${props.placeholder}
          value=${props.query}
          onInput=${(/** @type {Event} */ event) => props.onQuery(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
          onKeyDown=${onKeyDown}
        />`}
    <//>
    ${props.children}
    ${
      listed
        ? html`<div class="picker-list">
            <${OptionList}
              id=${listId}
              label=${props.listLabel}
              options=${props.options}
              index=${index}
              render=${props.renderOption}
              onPick=${props.onPick}
            />${props.footer}
          </div>`
        : props.empty
    }
  </div>`;
};
