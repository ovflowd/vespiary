import { ProjectLink } from '../../components/project-link.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { classes, html } from '../../lib/html.mjs';
import { TaskActions } from './planned-actions.mjs';
import { STATES } from './states.mjs';
import { TaskMeta } from './task-meta.mjs';
import { taskSort } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ hidden?:string[],sort?:string,task: any, project: any, said?: boolean, move?: { grip: Markup | null, drop: Record<string, (event: DragEvent) => void> }, onOpen: () => void, onJobs: () => void, reload: () => unknown, take?: () => unknown }}
 * props - The task, its project, whether its column says its state already,
 * how it moves, how to open it and its jobs, how to read the board again, and
 * how to take it off a board filled by hand
 * @returns {Markup} Its card
 */
export const TaskCard = ({
  task,
  hidden = [],
  project,
  sort = taskSort(),
  said = ['todo', 'needs-you'].includes(task.state) || task.stage === 'done',
  move,
  onOpen,
  onJobs,
  reload,
  take,
}) => {
  const [words, tone] = STATES[task.state] ?? [task.state, 'neutral'];

  return html`<li class="task-card" data-card=${task.id} ...${move?.drop}>
    <button type="button" class="task-card-title" onClick=${onOpen}>
      ${task.title}
    </button>
    <${TaskMeta} hidden=${hidden} task=${task} onJobs=${onJobs} />
    <div class="task-card-foot">
      ${!hidden.includes('State') && !said && html`<${Badge} tone=${tone}>${words}<//>`}
      ${
        !hidden.includes('Project') &&
        html`<span class="small truncate">
          <${ProjectLink} project=${project} fallback=${task.projectId} />
        </span>`
      }
      <div class="row-actions control-row" data-size="small">
        ${move?.grip}
        <${TaskActions}
          task=${task}
          project=${project}
          ordered=${sort === 'order'}
          onEdit=${onOpen}
          onJobs=${onJobs}
          reload=${reload}
          take=${take}
        />
      </div>
    </div>
  </li>`;
};

/**
 * @param {{ label: string, total: number, class?: string, toggle?: Markup, drop?: Record<string, (event: DragEvent) => void>, children?: Markup }}
 * props - The column's name, how many tasks it has, its class, what folds it,
 * what takes a dragged card, and its cards
 * @returns {Markup} The column
 */
export const Column = ({
  label,
  total,
  class: extra,
  toggle,
  drop,
  children,
}) =>
  html`<section
    class=${classes('task-column', extra)}
    aria-label=${label}
    ...${drop}
  >
    <div class="task-column-head">
      <h2>${label} <span class="count calm">${total}</span></h2>
      ${toggle}
    </div>
    ${total === 0 && html`<p class="muted small">Nothing here</p>`} ${children}
  </section>`;
