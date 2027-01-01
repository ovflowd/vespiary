/** Goals on the Tasks page: how far each is, and its tasks in their order. */

import { useState } from 'preact/hooks';

import { Icon } from '../../components/icons.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { plural } from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import { GoalActions, isStarted } from './goal-actions.mjs';
import { TaskActions } from './planned-actions.mjs';
import { STATES } from './states.mjs';
import { TaskMeta } from './task-meta.mjs';
import { useFinishedGoals, useGoal } from './use-goals.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

const STAGES = /** @type {Record<string, [string, Tone]>} */ ({
  draft: ['Not started', 'neutral'],
  open: ['Running', 'info'],
  paused: ['Paused', 'warn'],
  done: ['Done', 'ok'],
});

/**
 * @param {any} task - A task of a goal
 * @returns {[string, Tone]} How far it is, in the words of its goal
 */
const stateOf = task =>
  task.state === 'todo' && task.waits
    ? ['Waiting', 'neutral']
    : (STATES[task.state] ?? [task.state, 'neutral']);

/**
 * @param {any[]} tasks - The tasks of a goal, in order
 * @param {any} task - One of them
 * @returns {{ up?: string, down?: string }} The open tasks it can change places
 * with
 */
const neighbours = (tasks, task) => {
  if (task.stage !== 'open') {
    return {};
  }

  const open = tasks.filter(item => item.stage === 'open');
  const at = open.findIndex(item => item.id === task.id);

  return { up: open[at - 1]?.id, down: open[at + 1]?.id };
};

/**
 * @param {{ task: any, number: number, beside: { up?: string, down?: string }, project: any, onOpen: () => void, onJobs: () => void, reload: () => unknown }}
 * props - The task, its place, what it can change places with, its project, how
 * to open it and its jobs, and how to read the goal again
 * @returns {Markup} Its line
 */
const GoalTask = ({
  task,
  number,
  beside,
  project,
  onOpen,
  onJobs,
  reload,
}) => {
  const [words, tone] = stateOf(task);

  return html`<li
    class=${classes('goal-task', task.stage !== 'open' && 'over')}
  >
    <span class="goal-number muted small" aria-hidden="true">${number}</span>
    <div class="goal-task-words">
      <button type="button" class="goal-task-title" onClick=${onOpen}>
        ${task.title}
      </button>
      ${task.waits && html`<p class="small goal-note">${task.waits}</p>`}
      <${TaskMeta} task=${task} onJobs=${onJobs} />
    </div>
    <span class="goal-task-state"><${Badge} tone=${tone}>${words}<//></span>
    <div class="row-actions control-row" data-size="small">
      <${TaskActions}
        task=${task}
        project=${project}
        beside=${beside}
        compact=${true}
        onEdit=${onOpen}
        onJobs=${onJobs}
        reload=${reload}
      />
    </div>
  </li>`;
};

/**
 * @param {{ id: string, project: any, onOpen: (task: any) => void, onJobs: (task: any) => void, reload: () => unknown }}
 * props - The goal, its project, how to open a task and its jobs, and how to
 * read the page again
 * @returns {Markup} Its tasks
 */
const GoalTasks = ({ id, project, onOpen, onJobs, reload }) => {
  const { data, error, reload: again } = useGoal(id);

  if (!data) {
    return error
      ? html`<${ErrorNotice} error=${error} retry=${again} />`
      : html`<${SkeletonCard} label="Loading tasks" />`;
  }

  const { body } = data.goal;
  const started = isStarted(data.goal);
  const tasks = data.goal.tasks.map((/** @type {any} */ task) => ({
    ...task,
    goalStarted: started,
  }));
  /** @returns {Promise<unknown>} Once the goal and the page are read again */
  const both = () => Promise.all([again(), reload()]);

  return html`${body && html`<p class="task-text muted small">${body}</p>`}
  ${
    tasks.length === 0
      ? html`<p class="muted small">No tasks yet. Add one from the menu.</p>`
      : html`<ol class="goal-tasks">
          ${tasks.map(
            (/** @type {any} */ task, /** @type {number} */ index) =>
              html`<${GoalTask}
                key=${task.id}
                task=${task}
                number=${index + 1}
                beside=${neighbours(tasks, task)}
                project=${project}
                onOpen=${() => onOpen(task)}
                onJobs=${() => onJobs(task)}
                reload=${both}
              />`
          )}
        </ol>`
  }`;
};

/**
 * @param {{ goal: any }} props - A goal
 * @returns {Markup} How far it is, in a line
 */
const GoalNumbers = ({ goal }) => {
  const [words, tone] = STAGES[goal.stage] ?? [goal.stage, 'neutral'];

  return html`<${Badge} tone=${tone}>${words}<//>
    <span>${goal.done} of ${goal.total} done</span>
    ${goal.running > 0 && html`<span>${goal.running} running</span>`}
    ${
      goal.needsYou > 0 &&
      html`<span class="goal-needs">${goal.needsYou} needs you</span>`
    }`;
};

/**
 * @param {{ goal: any, open: boolean, onToggle: () => void, projects: any[], actions: any }}
 * props - The goal, whether its tasks show, how to change that, the projects,
 * and how to add to it, change it, open its tasks and read the page again
 * @returns {Markup} The goal
 */
const GoalCard = ({ goal, open, onToggle, projects, actions }) => {
  const project = projects.find(item => item.id === goal.projectId);
  const body = `goal-${goal.id}`;

  return html`<li class="card goal" data-goal=${goal.id}>
    <div class="goal-head">
      <h2>
        <button
          type="button"
          class="goal-toggle"
          aria-expanded=${open}
          aria-controls=${open ? body : undefined}
          onClick=${onToggle}
        >
          <${Icon} name="down" />
          <span>${goal.title}</span>
        </button>
      </h2>
      <div class="goal-facts small muted">
        <${GoalNumbers} goal=${goal} />
        <span class="truncate">
          <${ProjectLink} project=${project} fallback=${goal.projectId} />
        </span>
      </div>
      <${GoalActions}
        goal=${goal}
        project=${project}
        onAddTask=${() => actions.addTask(goal)}
        onEdit=${() => actions.edit(goal)}
        reload=${actions.reload}
      />
    </div>
    ${goal.reason && html`<p class="small goal-note">${goal.reason}</p>`}
    ${
      open &&
      html`<div class="goal-body" id=${body}>
        <${GoalTasks}
          id=${goal.id}
          project=${project}
          onOpen=${actions.open}
          onJobs=${actions.jobs}
          reload=${actions.reload}
        />
      </div>`
    }
  </li>`;
};

/**
 * Which goals show their tasks. Until somebody chooses, the first that needs
 * them or runs is open, so a phone shows one at a time.
 *
 * @param {any[]} goals - The goals listed
 * @returns {[(id: string) => boolean, (id: string) => void]} Whether one is
 * open, and how to fold or unfold it
 */
const useUnfolded = goals => {
  const [chosen, setChosen] = useState(
    /** @type {Record<string, boolean>} */ ({})
  );
  const first =
    goals.find(goal => goal.needsYou > 0) ??
    goals.find(goal => goal.stage !== 'done');
  /**
   * @param {string} id - A goal
   * @returns {boolean} Whether its tasks show
   */
  const isOpen = id => chosen[id] ?? id === first?.id;

  return [isOpen, id => setChosen(now => ({ ...now, [id]: !isOpen(id) }))];
};

/**
 * The goals that are done, folded away.
 *
 * @param {{ total: number, project: string, projects: any[], actions: any }}
 * props - How many there are, the project filtered to, the projects, and what
 * can be done with a goal
 * @returns {Markup} The button and the goals
 */
const Finished = ({ total, project, projects, actions }) => {
  const [shown, setShown] = useState(false);
  const { data, error, reload } = useFinishedGoals(shown, project);
  const [isOpen, toggle] = useUnfolded([]);

  return html`<p class="muted small row task-folded">
      <button
        type="button"
        class="link-button"
        aria-expanded=${shown}
        onClick=${() => setShown(!shown)}
      >
        ${shown ? 'Hide' : 'Show'} ${plural(total, 'finished goal')}
      </button>
    </p>
    ${shown && html`<${ErrorNotice} error=${error} retry=${reload} />`}
    ${
      shown &&
      data &&
      html`<ul class="goal-list">
        ${data.goals.map(
          (/** @type {any} */ goal) =>
            html`<${GoalCard}
              key=${goal.id}
              goal=${goal}
              open=${isOpen(goal.id)}
              onToggle=${() => toggle(goal.id)}
              projects=${projects}
              actions=${actions}
            />`
        )}
      </ul>`
    }`;
};

/**
 * The goals, each with how far it is, and its tasks when unfolded.
 *
 * @param {{ data: any, project: string, projects: any[], actions: { open: (task: any) => void, jobs: (task: any) => void, addTask: (goal: any) => void, edit: (goal: any) => void, reload: () => unknown } }}
 * props - The goals read, the project filtered to, the projects, and what can
 * be done with a goal and its tasks
 * @returns {Markup} The list
 */
export const Goals = ({ data, project, projects, actions }) => {
  const [isOpen, toggle] = useUnfolded(data.goals);

  return html`<section class="goals stack" aria-label="Goals">
    ${
      data.goals.length > 0 &&
      html`<ul class="goal-list">
        ${data.goals.map(
          (/** @type {any} */ goal) =>
            html`<${GoalCard}
              key=${goal.id}
              goal=${goal}
              open=${isOpen(goal.id)}
              onToggle=${() => toggle(goal.id)}
              projects=${projects}
              actions=${actions}
            />`
        )}
      </ul>`
    }
    ${
      data.finished > 0 &&
      html`<${Finished}
        total=${data.finished}
        project=${project}
        projects=${projects}
        actions=${actions}
      />`
    }
  </section>`;
};
