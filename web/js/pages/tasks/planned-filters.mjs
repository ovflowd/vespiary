import { SelectField } from '../../components/fields/select-field.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { SORTS } from './states.mjs';
import { taskSort } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */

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
 * @param {any[]} [goals] - The goals, once one was made
 * @param {boolean} [board] - Saved boards have their own goal filter
 * @returns {Markup} The fields
 */
export const plannedFields = (goals = [], board = false) => {
  const sort = taskSort();
  const goal = location.value.query.get('goal') ?? '';

  return html`${
      !board &&
      (goals.length > 0 || goal) &&
      html`<${SelectField}
        label="Goal"
        value=${goal}
        onChange=${(/** @type {string} */ value) => setQuery({ goal: value || null, page: null })}
        options=${[
          { value: '', label: 'All goals' },
          { value: 'none', label: 'No goal' },
          ...goals.map(item => ({ value: item.id, label: item.title })),
        ]}
      />`
    }
    <${SelectField}
      label="Sort"
      value=${sort}
      onChange=${change('sort', SORTS)}
      options=${SORTS}
    />`;
};
