import { ACTIONS_COLUMN, DataTable } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';
import { JobRow } from './job-row.mjs';
/** @import {Markup} from '../../types.d.ts' */
/** @import {Selection} from '../queue.mjs' */
/**
 * The checkbox heading the selection column: picks or drops every job of the
 * page.
 *
 * @param {{ list: any[], selection: Selection }} props - The jobs shown and
 * the selection
 * @returns {Markup} The checkbox
 */
const SelectAll = ({ list, selection }) => {
  const picked = list.filter(job => selection.ids.has(job.id)).length;

  return html`<input
    type="checkbox"
    aria-label="Select every job on this page"
    checked=${list.length > 0 && picked === list.length}
    indeterminate=${picked > 0 && picked < list.length}
    onChange=${(/** @type {any} */ event) =>
      selection.pickAll(
        list.map(job => job.id),
        event.currentTarget.checked
      )}
  />`;
};

/**
 * The jobs table of a view; the history's rows can be picked.
 *
 * @param
 * {{ active: boolean, list: any[], projects: any[], reload: () => void, selection?: Selection }}
 * props - Whether the active view is shown, the jobs, the projects, a reload
 * and, in the history, the selection
 * @returns {Markup} The table
 */
export const JobsTable = ({ active, list, projects, reload, selection }) => {
  /** @param {string} id - A project id */
  const projectName = id => projects.find(item => item.id === id)?.name ?? id;

  return html`<${DataTable}
    card=${true}
    caption=${active ? 'Active jobs' : 'Finished jobs'}
    columns=${[
      selection
        ? {
            label: html`<${SelectAll} list=${list} selection=${selection} />`,
            class: 'select-cell',
          }
        : null,
      active ? { label: '#', class: 'num' } : null,
      'Job',
      'Project',
      'State',
      'Agent',
      active ? 'Created' : 'Finished',
      ACTIONS_COLUMN,
    ]}
  >
    ${list.map(
      job =>
        html`<${JobRow}
          job=${job}
          active=${active}
          project=${projectName(job.projectId)}
          reload=${reload}
          selected=${selection?.ids.has(job.id) ?? false}
          onSelect=${selection?.pick}
        />`
    )}
  <//>`;
};
