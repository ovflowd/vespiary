import { SelectField } from '../../components/fields/select-field.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { SHOWN, SORTS } from './states.mjs';
import { plannedView, saveView } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The board has no choice of state, so choosing it drops one.
 *
 * @param {string} view - `table` or `board`
 * @returns {void}
 */
const chooseView = view => {
  saveView(view);
  setQuery({ view, page: null, ...(view === 'board' && { show: null }) });
};

/**
 * Table or board.
 *
 * @returns {Markup} The switch
 */
export const ViewSwitch = () =>
  html`<${FilterChips}
    label="View"
    value=${plannedView().board ? 'board' : 'table'}
    onChange=${chooseView}
    chips=${[
      { value: 'table', label: 'Table' },
      { value: 'board', label: 'Board' },
    ]}
  />`;

/**
 * @param {string} name - A parameter of the address
 * @param {{ value: string }[]} options - Its choices, the first its default
 * @returns {(value: string) => void} The change handler
 */
const change = (name, options) => value =>
  setQuery({ [name]: value === options[0].value ? null : value, page: null });

/**
 * What narrows and sorts the written tasks, beside project and search.
 *
 * @returns {Markup} The fields
 */
export const plannedFields = () => {
  const { board, show, sort } = plannedView();

  return html`${
      !board &&
      html`<${SelectField}
        label="Show"
        value=${show}
        onChange=${change('show', SHOWN)}
        options=${SHOWN}
      />`
    }
    <${SelectField}
      label="Sort"
      value=${sort}
      onChange=${change('sort', SORTS)}
      options=${SORTS}
    />`;
};
