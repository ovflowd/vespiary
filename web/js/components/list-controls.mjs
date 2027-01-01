import { toChildArray } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * On a phone the filters fold away behind this button, which the stylesheet
 * shows there only, so the list starts on the first screen. The row carries
 * the state, since its fields are the page's own.
 *
 * @param {{ active: number }} props - How many of them apply
 * @returns {Markup} The button
 */
const FilterToggle = ({ active }) => {
  const button = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    button.current?.closest('.filters')?.toggleAttribute('data-open', open);
  }, [open]);

  return html`<button
    ref=${button}
    type="button"
    class="filters-toggle"
    aria-expanded=${open}
    onClick=${() => setOpen(!open)}
  >
    <${Icon}
      name="filter"
    />Filters${active > 0 && html` <span class="count calm">${active}</span>`}
  </button>`;
};

/** A row of up to this many controls is short enough for a phone. */
const SHORT_ROW = 3;

/**
 * A row of filter fields above a list, their labels above them, with what
 * they match at the end of the row. On a phone only the search and a button
 * for the rest show. With `onSubmit` the row is a search form
 * that applies when submitted (put a submit button among the fields); without
 * it, each field applies as it changes.
 *
 * @param
 * {{ label?: string, active?: number, onSubmit?: () => void, summary?: Markup, folds?: boolean, children: Markup }}
 * props - The accessible name of the row, how many filters besides the search
 * narrow the list, the submit handler, what to show at its end (a count),
 * whether a short row folds too, and the fields
 * @returns {Markup} The filter row
 */
export const FilterBar = ({
  label = 'Filters',
  active = 0,
  onSubmit,
  summary,
  folds,
  children,
}) => {
  const end = summary ? html`<span class="spacer"></span>${summary}` : null;
  const long = toChildArray(children).length > SHORT_ROW;
  const fold = folds || long ? 'true' : undefined;
  const content = html`${fold ? html`<${FilterToggle} active=${active} />` : null}${children}${end}`;
  if (!onSubmit) {
    return html`<div
      class="row filters control-row"
      role="group"
      aria-label=${label}
      data-fold=${fold}
    >
      ${content}
    </div>`;
  }

  /** @param {SubmitEvent} event - The form's submit */
  const submit = event => {
    event.preventDefault();
    onSubmit();
  };

  return html`<form
    class="row filters control-row"
    role="search"
    aria-label=${label}
    data-fold=${fold}
    onSubmit=${submit}
  >
    ${content}
  </form>`;
};
