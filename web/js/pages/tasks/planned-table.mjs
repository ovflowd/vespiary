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
 * @param {{ task: any, project: any, column?: string, ordered: boolean | 'top', onOpen: () => void, onJobs: () => void, reload: () => unknown, take?: () => unknown }}
 * props - The task, its project, its column on a board somebody made, whether
 * the list is in project order (`top` where a step up or down would not show),
 * how to open it and its jobs, how to read the
 * list again, and how to take it off a board filled by hand
 * @returns {Markup} The table row
 */
const PlannedRow = ({
  task,
  project,
  column,
  ordered,
  onOpen,
  onJobs,
  reload,
  take,
}) => {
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
    ${
      column !== undefined &&
      // A row on a phone does not say the same thing twice.
      html`<td
        data-label="Column"
        data-empty=${column.toLowerCase() === words.toLowerCase() || undefined}
      >
        ${column}
      </td>`
    }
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
          take=${take}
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
 * @param {{ planned: any, projects: any[], ordered: boolean | 'top', columns?: any[], onOpen: (task: any) => void, onJobs: (task: any) => void, take?: (task: any) => unknown }}
 * props - The loaded page, the projects, whether it is in project order, the
 * columns of a board somebody made, how to open a task and its jobs, and how
 * to take one off a board filled by hand
 * @returns {Markup} The table
 */
export const PlannedTable = ({
  planned,
  projects,
  ordered,
  columns,
  onOpen,
  onJobs,
  take,
}) => {
  const { data, loading, footer, reload } = planned;

  return html`<${DataTable}
    class="card flush table-wrap stacked-table task-table planned-table"
    card=${loading}
    detail
    busy=${loading}
    footer=${footer}
    caption="Planned tasks"
    columns=${['Task', 'State', columns ? 'Column' : null, 'Project', ACTIONS_COLUMN]}
  >
    ${data?.tasks.map(
      (/** @type {any} */ task) =>
        html`<${PlannedRow}
          key=${task.id}
          task=${task}
          project=${projects.find(item => item.id === task.projectId)}
          column=${columns && (columns.find(item => item.id === task.columnId)?.name ?? '')}
          ordered=${ordered}
          onOpen=${() => onOpen(task)}
          onJobs=${() => onJobs(task)}
          reload=${reload}
          take=${take && (() => take(task))}
        />`
    )}
  <//>`;
};
