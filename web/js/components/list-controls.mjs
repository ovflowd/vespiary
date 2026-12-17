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
    return html`<div class="row filters" role="group" aria-label=${label}>
      ${children}${end}
    </div>`;
  }

  /** @param {SubmitEvent} event - The form's submit */
  const submit = event => {
    event.preventDefault();
    onSubmit();
  };

  return html`<form
    class="row filters"
    role="search"
    aria-label=${label}
    onSubmit=${submit}
  >
    ${children}${end}
  </form>`;
};

/**
 * @typedef {object} PagerProps
 * @property {string} label - Accessible name of the controls, e.g. `History
 * pages`
 * @property {Markup} range - What the page shows, e.g. `51–100 of 340`;
 * announced when it changes
 * @property {boolean} hasPrevious - Whether there is a page before this one
 * @property {boolean} hasNext - Whether there is a page after this one
 * @property {() => void} onPrevious - Goes to the page before
 * @property {() => void} onNext - Goes to the page after
 * @property {string} [previousLabel] - Text of the first button, `Previous`
 * by default
 * @property {string} [nextLabel] - Text of the second button, `Next` by
 * default
 */

/**
 * Previous and next buttons under a list longer than a page, with the range
 * shown beside them. Nothing renders when everything fits on one page.
 *
 * @param {PagerProps} props - The range, where the buttons lead, and their
 * text
 * @returns {Markup} The page controls, or nothing
 */
export const Pager = ({
  label,
  range,
  hasPrevious,
  hasNext,
  onPrevious,
  onNext,
  previousLabel = 'Previous',
  nextLabel = 'Next',
}) => {
  if (!hasPrevious && !hasNext) {
    return null;
  }

  return html`<nav class="pager" aria-label=${label}>
    <span class="muted small" aria-live="polite">${range}</span>
    <button
      type="button"
      class="small"
      disabled=${!hasPrevious}
      onClick=${onPrevious}
    >
      <span aria-hidden="true">‹</span> ${previousLabel}
    </button>
    <button type="button" class="small" disabled=${!hasNext} onClick=${onNext}>
      ${nextLabel} <span aria-hidden="true">›</span>
    </button>
  </nav>`;
};
