import { classes, html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * One chip: the value it filters by, its text, an icon before it and a detail
 * after it (a count, a placeholder, a failure), and `danger` for a choice that
 * failed to load.
 *
 * @typedef {object} FilterChip
 * @property {string} value - What picking it filters by
 * @property {Markup} label - Its text, its accessible name with the detail
 * @property {Markup} [icon] - A decorative icon before the text
 * @property {Markup} [detail] - What follows the text
 * @property {boolean} [danger] - Marks a choice that failed
 */

/**
 * A row of chips that narrows a list to one choice, the first usually all of
 * it: each is a toggle button, pressed while it is the one applied, so the
 * keyboard reaches each and screen readers say which is on.
 *
 * @param
 * {{ label: string, value: string, onChange: (value: string) => void, chips: FilterChip[] }}
 * props - The group's accessible name, the chip applied, the change handler
 * and the chips
 * @returns {Markup} The chips
 */
export const FilterChips = ({ label, value, onChange, chips }) =>
  html`<div class="filter-chips" role="group" aria-label=${label}>
    ${chips.map(
      chip =>
        html`<button
          type="button"
          class=${classes('filter-chip', chip.danger && 'danger')}
          aria-pressed=${chip.value === value ? 'true' : 'false'}
          onClick=${() => onChange(chip.value)}
        >
          ${chip.icon}<span>${chip.label}</span>${chip.detail}
        </button>`
    )}
  </div>`;
