import { SelectField } from '../../components/fields.mjs';
import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Changes one filter in the URL, back on the first page of the history.
 *
 * @param {string} key - `project` or `state`
 * @returns {(value: string) => void} The select's change handler
 */
const filterBy = key => value =>
  setQuery({ [key]: value, before: null, after: null });

/**
 * The project and state filters of the queue, kept in the URL, laid out like
 * the other filter rows of the app (the audit log's), with a summary of what
 * they match at the end of the row.
 *
 * @param
 * {{ projects: any[], project: string, state: string, states: string[], children?: Markup }}
 * props - Projects to pick from, the picked project and state, the states of
 * the view, and what to show at the end of the row
 * @returns {Markup} The filter row
 */
export const QueueFilters = ({ projects, project, state, states, children }) =>
  html`<div class="row filters" role="group" aria-label="Filters">
    <${SelectField}
      label="Project"
      value=${project}
      onChange=${filterBy('project')}
      options=${[
        { value: '', label: 'All projects' },
        ...projects.map(item => ({ value: item.name, label: item.name })),
      ]}
    />
    <${SelectField}
      label="State"
      value=${state}
      onChange=${filterBy('state')}
      options=${states.map(item => ({ value: item, label: item || 'Any' }))}
    />
    ${children ? html`<span class="spacer"></span>${children}` : null}
  </div>`;
