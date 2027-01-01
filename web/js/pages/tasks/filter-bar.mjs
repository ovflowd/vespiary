/** The row that narrows a tab of the Tasks page. */

import { SearchField } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { MAX_SEARCH } from '../queue/query.mjs';
import { projectsOf } from './boards.mjs';
import { QueueJob } from './header.mjs';
import { plannedFields } from './planned-filters.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * Changes a filter in the URL, back on the first page.
 *
 * @param {'state' | 'project' | 'q'} key - The filter
 * @returns {(value: string) => void} The change handler
 */
export const filterBy = key => value => setQuery({ [key]: value, page: null });

/**
 * The project filter and the search of a tab.
 *
 * @param {{ filters: TaskFilters, projects: any[], board: any, goals?: any[] }}
 * props - The filters, the projects, the board shown, if one somebody made, and
 * the goals
 * @returns {Markup} The filter row
 */
export const TaskFilterBar = ({ filters, projects, board, goals }) =>
  html`<${FilterBar}
    folds=${filters.state === 'planned'}
    active=${[filters.project, ...['goal', 'sort'].map(name => location.value.query.get(name))].filter(Boolean).length}
  >
    <${SelectField}
      label="Project"
      value=${filters.project}
      onChange=${filterBy('project')}
      options=${[
        { value: '', label: 'All projects' },
        ...projectsOf(board, projects).map(({ name }) => ({
          value: name,
          label: name,
        })),
      ]}
    />
    ${
      filters.state !== 'goals' &&
      html`<${SearchField}
        label="Search tasks"
        value=${filters.q}
        onChange=${filterBy('q')}
        placeholder=${
          filters.state === 'planned'
            ? 'Title or text'
            : 'Issue number, address or job title'
        }
        maxLength=${MAX_SEARCH}
      />`
    }
    ${filters.state === 'planned' && plannedFields(goals, Boolean(board))}
    ${filters.state === 'issues' && html`<${QueueJob} projects=${projects} />`}
  <//>`;
