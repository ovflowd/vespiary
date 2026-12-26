import { SearchField } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { filterChange, MAX_SEARCH } from './query.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Changes one filter in the URL, back on the first page of the history.
 *
 * @param {'project' | 'state' | 'q' | 'relation'} key - The filter
 * @returns {(value: string) => void} The field's change handler
 */
const filterBy = key => value => setQuery(filterChange(key, value));

/**
 * @typedef {object} QueueFiltersProps
 * @property {any[]} projects - Projects to pick from
 * @property {string} project - The picked project
 * @property {string} state - The picked state
 * @property {string[]} states - The states of the view
 * @property {string} [relation] - Relationship
 * @property {string} q - The search
 * @property {{ current: HTMLInputElement | null }} [searchRef] - Receives the
 * search input
 * @property {Markup} [children] - What to show at the end of the row
 */

/**
 * The project, state and search filters of the queue, kept in the URL, with
 * a summary of what they match at the end of the row.
 *
 * @param {QueueFiltersProps} props - The filters and what they offer
 * @returns {Markup} The filter row
 */
export const QueueFilters = ({
  projects,
  project,
  state,
  states,
  relation = '',
  q,
  searchRef,
  children,
}) =>
  html`<${FilterBar}
    active=${[project, state, relation].filter(Boolean).length}
    summary=${children}
  >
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
    <${SelectField}
      label="Relation"
      value=${relation}
      onChange=${filterBy('relation')}
      options=${Object.entries({ '': 'Any', parent: 'Sub-job', followUpOf: 'Follow-up', fixOf: 'Fix', reviewOf: 'Review', retryOf: 'Retry', rerunOf: 'Rerun' }).map(([value, label]) => ({ value, label }))}
    />
    <${SearchField}
      label="Search jobs"
      value=${q}
      onChange=${filterBy('q')}
      placeholder="Title, prompt, id or branch"
      maxLength=${MAX_SEARCH}
      inputRef=${searchRef}
    />
  <//>`;
