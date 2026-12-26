import { useRef } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { useDebouncedSearch } from '../../lib/use-debounced-search.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { Icon } from '../icons.mjs';
import { Field, valueOf } from './field.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { FieldWiring, SearchFieldProps } from './types.d.ts' */

/** Quiet time after the last keystroke before a SearchField applies. */
export const SEARCH_DELAY_MS = 300;

/**
 * A search input in a Field that applies as typing pauses, with a button that
 * clears it at once.
 *
 * @param {SearchFieldProps} props - Label, change handler, timing and native attributes
 * @returns {Markup} The field
 */
export const SearchField = ({
  label,
  value,
  onChange,
  placeholder,
  showIcon,
  delayMs = SEARCH_DELAY_MS,
  maxLength,
  inputRef,
  ...native
}) => {
  const { text, setText, clear } = useDebouncedSearch(value, onChange, delayMs);
  /** @type {{ current: HTMLInputElement | null }} */
  const ownInput = useRef(null);
  const input = inputRef ?? ownInput;
  /** Empties the field and hands focus back to it. */
  const clearAndFocus = () => {
    clear();
    input.current?.focus();
  };

  return html`<${Field} label=${label}>
    ${(/** @type {FieldWiring} */ wiring) =>
      html`<div class="search-input">
        ${showIcon ? html`<${Icon} name="search" />` : null}
        <input
          ...${native}
          ...${wiring}
          ref=${input}
          type="search"
          value=${text}
          placeholder=${placeholder}
          maxlength=${maxLength}
          autocomplete="off"
          spellcheck=${false}
          onInput=${(/** @type {Event} */ event) => setText(valueOf(event))}
        />
        ${
          text
            ? html`<${IconButton}
                label="Clear the search"
                onClick=${clearAndFocus}
                icon="close"
              />`
            : null
        }
      </div>`}
  <//>`;
};
