import { useState } from 'preact/hooks';

import { ProjectLink } from '../../components/project-link.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { classes, html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { useCardMoves } from './card-moves.mjs';
import { TaskActions } from './planned-actions.mjs';
import { BOARD, DONE, STATES, WORK_STATES } from './states.mjs';
import { TaskMeta } from './task-meta.mjs';
import { plannedView, useDoneTasks } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/** The cards a column shows at first, and adds at a time. */
const STEP = 20;

/**
 * The columns as a card is moved between them: one not started is in none of
 * the states, and work that is done belongs to the last column.
 */
const MOVE_COLUMNS = [...BOARD, DONE].map(({ id, label }) => ({
  id,
  name: label,
  states: /** @type {string[]} */ (
    { todo: [], active: WORK_STATES }[id] ?? [id]
  ),
}));

/**
 * @param {{ task: any, project: any, said?: boolean, move?: { grip: Markup | null, drop: Record<string, (event: DragEvent) => void> }, onOpen: () => void, onJobs: () => void, reload: () => unknown, take?: () => unknown }}
 * props - The task, its project, whether its column says its state already,
 * how it moves, how to open it and its jobs, how to read the board again, and
 * how to take it off a board filled by hand
 * @returns {Markup} Its card
 */
export const TaskCard = ({
  task,
  project,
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
    <${TaskMeta} task=${task} onJobs=${onJobs} />
    <div class="task-card-foot">
      ${!said && html`<${Badge} tone=${tone}>${words}<//>`}
      <span class="small truncate">
        <${ProjectLink} project=${project} fallback=${task.projectId} />
      </span>
      <span class="spacer"></span>
      <div class="row-actions control-row" data-size="small">
        ${move?.grip}
        <${TaskActions}
          task=${task}
          project=${project}
          compact=${true}
          ordered=${plannedView().sort === 'order' && 'top'}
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
 * @param {{ id: string, tasks: any[], total: number, card: (task: any, shown: any[]) => Markup }}
 * props - The column, the tasks it was given, how many it has, and how one
 * looks among those shown
 * @returns {Markup} Its cards, and how to see more of them
 */
const Cards = ({ id, tasks, total, card }) => {
  const [shown, setShown] = useState(STEP);
  const more = tasks.length > shown;
  const visible = tasks.slice(0, shown);

  return html`<ul>
      ${visible.map(task => card(task, visible))}
    </ul>
    ${
      more &&
      html`<button
        type="button"
        class="small"
        onClick=${() => setShown(shown + STEP)}
      >
        Show more
      </button>`
    }
    ${
      !more &&
      total > tasks.length &&
      html`<button
        type="button"
        class="small"
        onClick=${() => setQuery({ show: id, view: 'table', page: null })}
      >
        See all ${total} in the table
      </button>`
    }`;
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

/**
 * The done tasks, folded away until asked for.
 *
 * @param {{ filters: TaskFilters, total: number, drop: Record<string, (event: DragEvent) => void>, card: (task: any, reload: () => unknown) => Markup }}
 * props - The filters, how many are done, what takes a dragged card, and how
 * one looks
 * @returns {Markup} The column
 */
const DoneColumn = ({ filters, total, drop, card }) => {
  const [open, setOpen] = useState(false);
  const { data, error, reload } = useDoneTasks(filters, open);
  const toggle =
    total > 0 &&
    html`<button
      type="button"
      class="link-button small"
      aria-expanded=${open}
      aria-label=${`${open ? 'Hide' : 'Show'} ${total} done`}
      onClick=${() => setOpen(!open)}
    >
      ${open ? 'Hide' : 'Show'}
    </button>`;

  return html`<${Column}
    label=${DONE.label}
    total=${total}
    class=${open && 'unfolded'}
    toggle=${toggle}
    drop=${drop}
  >
    ${open && html`<${ErrorNotice} error=${error} retry=${reload} />`}
    ${open && !data && !error && html`<${SkeletonCard} label="Loading done tasks" />`}
    ${
      open &&
      data &&
      html`<${Cards}
        id=${DONE.id}
        total=${total}
        tasks=${data.tasks}
        card=${(/** @type {any} */ task) => card(task, reload)}
      />`
    }
  <//>`;
};

/**
 * The tasks by how far they are: the open ones, and the done ones folded away.
 *
 * @param {{ planned: any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }}
 * props - The loaded board, the projects, the filters, and how to open a task
 * and its jobs
 * @returns {Markup} The columns
 */
export const Board = ({ planned, projects, filters, onOpen, onJobs }) => {
  const { data, loading, reload } = planned;
  const moves = useCardMoves({
    columns: MOVE_COLUMNS,
    projects,
    ordered: plannedView().sort === 'order',
  });

  if (loading || !data?.columns) {
    return loading
      ? html`<${SkeletonCard} count=${3} label="Loading board" />`
      : null;
  }

  /**
   * @param {any} task - A task
   * @param {{ move?: ReturnType<typeof moves.card>, also?: () => unknown }} [more]
   * - How it moves, and reads its column again when it has its own
   * @returns {Markup} Its card
   */
  const card = (task, { move, also } = {}) =>
    html`<${TaskCard}
      key=${task.id}
      task=${task}
      move=${move}
      project=${projects.find(item => item.id === task.projectId)}
      onOpen=${() => onOpen(task)}
      onJobs=${() => onJobs(task)}
      reload=${() => Promise.all([reload(), also?.()])}
    />`;

  return html`<div class="task-board">
    ${BOARD.map(({ id, label, states }) => {
      const total = data.columns[id];
      const tasks = data.tasks.filter((/** @type {any} */ task) =>
        states.includes(task.state)
      );

      const column = /** @type {typeof MOVE_COLUMNS[number]} */ (
        MOVE_COLUMNS.find(item => item.id === id)
      );

      return html`<${Column}
        key=${id}
        label=${label}
        total=${total}
        drop=${moves.column(column, reload)}
      >
        <${Cards}
          id=${id}
          total=${total}
          tasks=${tasks}
          card=${(/** @type {any} */ task, /** @type {any[]} */ shown) =>
            card(task, { move: moves.card(task, column, shown, reload) })}
        />
      <//>`;
    })}
    <${DoneColumn}
      filters=${filters}
      total=${data.done}
      drop=${moves.column(/** @type {typeof MOVE_COLUMNS[number]} */ (MOVE_COLUMNS.at(-1)), reload)}
      card=${(/** @type {any} */ task, /** @type {() => unknown} */ also) => card(task, { also })}
    />
  </div>`;
};
