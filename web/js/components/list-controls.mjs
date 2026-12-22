import { html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A row of filter fields above a list, their labels above them, with what
 * they match at the end of the row. With `onSubmit` the row is a search form
 * that applies when submitted (put a submit button among the fields); without
 * it, each field applies as it changes.
 *
 * @param
 * {{ label?: string, onSubmit?: () => void, summary?: Markup, children: Markup }}
 * props - The accessible name of the row, the submit handler, what to show at
 * its end (a count), and the fields
 * @returns {Markup} The filter row
 */
export const FilterBar = ({
  label = 'Filters',
  onSubmit,
  summary,
  children,
}) => {
  const end = summary ? html`<span class="spacer"></span>${summary}` : null;
  if (!onSubmit) {
    return html`<div
      class="row filters control-row"
      role="group"
      aria-label=${label}
    >
      ${children}${end}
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
    onSubmit=${submit}
  >
    ${children}${end}
  </form>`;
};
