import { ProjectLink } from '../../components/project-link.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { html } from '../../lib/html.mjs';
import { TaskActions, neighbours } from './planned-actions.mjs';
import { STATES } from './states.mjs';
import { TaskMeta } from './task-meta.mjs';

/** @import { useCardMoves } from './card-moves.mjs' */
/** @typedef {ReturnType<ReturnType<typeof useCardMoves>['card']>} RowMove */
/** @import { Markup } from '../../types.d.ts' */

/**
 * One task.
 *
 * @param {{ hidden?:string[],task: any, project: any, move: RowMove, ordered: boolean, beside?: ReturnType<typeof neighbours>, onOpen: () => void, onJobs: () => void, reload: () => unknown, take?: () => unknown }}
 * props - The task, its project, whether
 * the list is in project order, its displayed neighbours,
 * how to open it and its jobs, how to read the
 * list again, and how to take it off a board filled by hand
 * @returns {Markup} The table row
 */
const PlannedRow = ({
  task,
  hidden = [],
  project,
  ordered,
  move,
  beside,
  onOpen,
  onJobs,
  reload,
  take,
}) => {
  const [words, tone] = STATES[task.state] ?? [task.state, 'neutral'];

  return html`<tr data-card=${task.id} ...${move.drop}>
    <td class="job-title">
      <div class="job-line">
        <button type="button" class="task-name" onClick=${onOpen}>
          ${task.title}
        </button>
      </div>
      <${TaskMeta} hidden=${hidden} task=${task} onJobs=${onJobs} />
    </td>
    ${!hidden.includes('State') && html`<td class="nowrap"><${Badge} tone=${tone}>${words}<//></td>`}
    ${
      !hidden.includes('Project') &&
      html`<td class="job-project">
        <${ProjectLink} project=${project} fallback=${task.projectId} />
      </td>`
    }
    <td class="actions-cell">
      <div class="row-actions control-row" data-size="small">
        ${move.grip}
        <${TaskActions}
          task=${task}
          project=${project}
          ordered=${ordered}
          beside=${beside}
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
 * The written tasks as a table.
 *
 * @param {{ hidden?:string[],planned: any, moveFor: (task:any)=>RowMove, projects: any[], ordered: boolean | 'top', onOpen: (task: any) => void, onJobs: (task: any) => void, take?: (task: any) => unknown }}
 * props - The loaded page, the projects, whether it is in project order, how to open a task and its jobs, and how
 * to take one off a board filled by hand
 * @returns {Markup} The table
 */
export const PlannedTable = ({
  planned,
  hidden = [],
  moveFor,
  projects,
  ordered,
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
    columns=${['Task', ...['State', 'Project'].filter(field => !hidden.includes(field)), ACTIONS_COLUMN]}
  >
    ${data?.tasks.map(
      (/** @type {any} */ task) =>
        html`<${PlannedRow}
          key=${task.id}
          hidden=${hidden}
          move=${moveFor(task)}
          task=${task}
          project=${projects.find(item => item.id === task.projectId)}
          ordered=${Boolean(ordered)}
          beside=${ordered === true ? neighbours(data.tasks, task) : undefined}
          onOpen=${() => onOpen(task)}
          onJobs=${() => onJobs(task)}
          reload=${reload}
          take=${take && (() => take(task))}
        />`
    )}
  <//>`;
};
