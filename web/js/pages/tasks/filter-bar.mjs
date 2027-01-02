/** The row that narrows a tab of the Tasks page. */

import { SearchField } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { MAX_SEARCH } from '../queue/query.mjs';
import { BoardFilters } from './board-filters.mjs';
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
 * @param {any} board - Selected board
 * @param {any[]} projects - Visible projects
 * @param {string} project - Temporary URL constraint
 * @returns {Markup} A shortcut to narrow a matching board to one project
 */
const projectField = (board, projects, project) => {
  const draft = board?.filters?.draft;
  const editing = draft?.membership === 'matching' && !project;
  const choices = projectsOf(board, projects);
  const selected =
    editing && draft.projects.length === 1
      ? choices.find(item => item.id === draft.projects[0])?.name
      : project;
  /** @param {string} name - Project name, or the saved scope */
  const narrow = name => {
    const found = choices.find(item => item.name === name);
    board.filters.change('projects')(
      found ? [found.id] : (board.projects ?? [])
    );
  };
  return html`<${SelectField}
    label="Project"
    value=${selected ?? ''}
    onChange=${editing ? narrow : filterBy('project')}
    options=${[
      {
        value: '',
        label: editing && board.projects ? 'Board projects' : 'All projects',
      },
      ...choices.map(({ name }) => ({ value: name, label: name })),
    ]}
  />`;
};

/**
 * The project filter and the search of a tab.
 *
 * @param {{ filters: TaskFilters, projects: any[], board: any, goals?: any[] }}
 * props - The filters, the projects, the board shown, if one somebody made, and
 * the goals
 * @returns {Markup} The filter row
 */
export const TaskFilterBar = ({ filters, projects, board, goals }) => {
  const draft = board?.filters?.draft;
  const search = draft?.membership === 'matching' && !filters.q;
  return html`<${FilterBar}
    folds=${filters.state === 'planned'}
    active=${[filters.project, ...['goal', 'sort'].map(name => location.value.query.get(name))].filter(Boolean).length}
  >
    ${projectField(board, projects, filters.project)}
    ${
      filters.state !== 'goals' &&
      html`<${SearchField}
        key=${board?.id}
        label="Search tasks"
        value=${search ? draft.q : filters.q}
        onChange=${search ? board.filters.change('q') : filterBy('q')}
        placeholder=${
          filters.state === 'planned'
            ? 'Title or text'
            : 'Issue number, address or job title'
        }
        maxLength=${MAX_SEARCH}
      />`
    }
    ${filters.state === 'planned' && !board && plannedFields(goals)}
    ${draft && html`<${BoardFilters} board=${board} projects=${projects} />`}
    ${filters.state === 'issues' && html`<${QueueJob} projects=${projects} />`}
  <//>`;
};
