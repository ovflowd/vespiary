import { ProjectLink } from '../../components/project-link.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { TaskActions } from './planned-actions.mjs';
import { STATES } from './states.mjs';
import { TaskMeta } from './task-meta.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * One task.
 *
 * @param {{ task: any, project: any, ordered: boolean, onOpen: () => void, onJobs: () => void, reload: () => unknown }}
 * props - The task, its project, whether the list is in project order, how to
 * open it and its jobs, and how to read the list again
 * @returns {Markup} The table row
 */
const PlannedRow = ({ task, project, ordered, onOpen, onJobs, reload }) => {
  const [words, tone] = STATES[task.state] ?? [task.state, 'neutral'];

  return html`<tr>
    <td class="job-title">
      <div class="job-line">
        <button type="button" class="task-name" onClick=${onOpen}>
          ${task.title}
        </button>
      </div>
      <${TaskMeta} task=${task} onJobs=${onJobs} />
    </td>
    <td class="nowrap"><${Badge} tone=${tone}>${words}<//></td>
    <td class="job-project">
      <${ProjectLink} project=${project} fallback=${task.projectId} />
    </td>
    <td class="actions-cell">
      <div class="row-actions control-row" data-size="small">
        <${TaskActions}
          task=${task}
          project=${project}
          ordered=${ordered}
          onEdit=${onOpen}
          onJobs=${onJobs}
          reload=${reload}
        />
      </div>
    </td>
  </tr>`;
};

/**
 * What the open tasks leave folded away, under them.
 *
 * @param {{ data: any }} props - The page
 * @returns {Markup} The buttons that show them
 */
export const FoldedAway = ({ data }) => {
  const folded = [
    [data?.done, 'done', 'done'],
    [data?.leftOut, 'left out', 'left-out'],
  ].filter(([count]) => Boolean(count));

  if (folded.length === 0) {
    return null;
  }

  return html`<p class="muted small row task-folded">
    ${folded.map(
      ([count, words, show]) =>
        html`<button
          type="button"
          class="link-button"
          onClick=${() => setQuery({ show: String(show), view: 'table', page: null })}
        >
          Show ${count} ${words}
        </button>`
    )}
  </p>`;
};

/**
 * The written tasks as a table.
 *
 * @param {{ planned: any, projects: any[], ordered: boolean, onOpen: (task: any) => void, onJobs: (task: any) => void }}
 * props - The loaded page, the projects, whether it is in project order, and
 * how to open a task and its jobs
 * @returns {Markup} The table
 */
export const PlannedTable = ({
  planned,
  projects,
  ordered,
  onOpen,
  onJobs,
}) => {
  const { data, loading, footer, reload } = planned;

  return html`<${DataTable}
    class="card flush table-wrap stacked-table task-table planned-table"
    card=${loading}
    detail
    busy=${loading}
    footer=${footer}
    caption="Planned tasks"
    columns=${['Task', 'State', 'Project', ACTIONS_COLUMN]}
  >
    ${data?.tasks.map(
      (/** @type {any} */ task) =>
        html`<${PlannedRow}
          key=${task.id}
          task=${task}
          project=${projects.find(item => item.id === task.projectId)}
          ordered=${ordered}
          onOpen=${() => onOpen(task)}
          onJobs=${() => onJobs(task)}
          reload=${reload}
        />`
    )}
  <//>`;
};
