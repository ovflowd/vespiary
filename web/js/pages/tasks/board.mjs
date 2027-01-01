import { useState } from 'preact/hooks';

import { ProjectLink } from '../../components/project-link.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { classes, html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { TaskActions } from './planned-actions.mjs';
import { BOARD, DONE, STATES } from './states.mjs';
import { TaskMeta } from './task-meta.mjs';
import { plannedView, useDoneTasks } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/** The cards a column shows at first, and adds at a time. */
const STEP = 20;

/**
 * @param {{ task: any, project: any, said?: boolean, onOpen: () => void, onJobs: () => void, reload: () => unknown, take?: () => unknown }}
 * props - The task, its project, whether its column says its state already,
 * how to open it and its jobs, how to read the board again, and how to take it
 * off a board filled by hand
 * @returns {Markup} Its card
 */
export const TaskCard = ({
  task,
  project,
  said = ['todo', 'needs-you'].includes(task.state) || task.stage === 'done',
  onOpen,
  onJobs,
  reload,
  take,
}) => {
  const [words, tone] = STATES[task.state] ?? [task.state, 'neutral'];

  return html`<li class="task-card">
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
 * @param {{ id: string, tasks: any[], total: number, card: (task: any) => Markup }}
 * props - The column, the tasks it was given, how many it has, and how one
 * looks
 * @returns {Markup} Its cards, and how to see more of them
 */
const Cards = ({ id, tasks, total, card }) => {
  const [shown, setShown] = useState(STEP);
  const more = tasks.length > shown;

  return html`<ul>
      ${tasks.slice(0, shown).map(card)}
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
 * @param {{ label: string, total: number, class?: string, toggle?: Markup, children?: Markup }}
 * props - The column's name, how many tasks it has, its class, what folds it,
 * and its cards
 * @returns {Markup} The column
 */
export const Column = ({ label, total, class: extra, toggle, children }) =>
  html`<section class=${classes('task-column', extra)} aria-label=${label}>
    <div class="task-column-head">
      <h2>${label} <span class="count calm">${total}</span></h2>
      ${toggle}
    </div>
    ${total === 0 && html`<p class="muted small">Nothing here</p>`} ${children}
  </section>`;

/**
 * The done tasks, folded away until asked for.
 *
 * @param {{ filters: TaskFilters, total: number, card: (task: any, reload: () => unknown) => Markup }}
 * props - The filters, how many are done, and how one looks
 * @returns {Markup} The column
 */
const DoneColumn = ({ filters, total, card }) => {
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

  if (loading || !data?.columns) {
    return loading
      ? html`<${SkeletonCard} count=${3} label="Loading board" />`
      : null;
  }

  /**
   * @param {any} task - A task
   * @param {() => unknown} [also] - Reads its column again, when it has its own
   * @returns {Markup} Its card
   */
  const card = (task, also) =>
    html`<${TaskCard}
      key=${task.id}
      task=${task}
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

      return html`<${Column} key=${id} label=${label} total=${total}>
        <${Cards}
          id=${id}
          total=${total}
          tasks=${tasks}
          card=${(/** @type {any} */ task) => card(task)}
        />
      <//>`;
    })}
    <${DoneColumn} filters=${filters} total=${data.done} card=${card} />
  </div>`;
};
