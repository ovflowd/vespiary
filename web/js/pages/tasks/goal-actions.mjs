/** What a viewer may do with a goal, and the buttons for it. */

import { ActionMenu } from '../../components/action-menu.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { startGoalShown } from './goal-dialog.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {any} [goal] - A goal
 * @returns {boolean} Whether somebody pressed Start on it and it is not done
 */
export const isStarted = goal =>
  goal?.stage === 'open' || goal?.stage === 'paused';

/**
 * @param {any} goal - A goal
 * @param {any} project - Its project
 * @returns {{ start: boolean, pause: boolean, edit: boolean, add: boolean }}
 * What the viewer may do with it, as the server decides it
 */
export const goalRights = (goal, project) => {
  const steer = may('steer', project);
  const person = me();
  const ownDraft =
    may('request', project) &&
    person !== null &&
    goal.createdBy === `person:${person}` &&
    goal.stage === 'draft';
  return {
    start:
      steer &&
      may('queue', project) &&
      (goal.stage === 'draft' || goal.stage === 'paused'),
    pause: steer && goal.stage === 'open',
    edit: steer || ownDraft,
    add: steer || (may('request', project) && !isStarted(goal)),
  };
};

/**
 * @param {() => Promise<unknown>} request - A change of a goal
 * @param {() => unknown} reload - Reads the page again
 * @returns {Promise<void>} Once done, or once its error is shown
 */
const change = async (request, reload) => {
  try {
    await request();
  } catch (error) {
    toastError(/** @type {Error} */ (error));
  }

  await reload();
};

/**
 * @param {any} goal - A goal
 * @returns {Promise<boolean>} Whether the person agreed to delete it
 */
const confirmDelete = goal =>
  confirmAction({
    title: 'Delete this goal?',
    body: `"${goal.title}" goes. Its tasks stay, and jobs at work go on.`,
    confirmLabel: 'Delete',
    danger: true,
  });

/**
 * @param {any} goal - A goal
 * @param {() => unknown} reload - Reads the page again
 * @returns {{ start: () => Promise<void>, pause: () => Promise<void>, remove: () => Promise<void> }}
 * What its buttons do
 */
const goalChanges = (goal, reload) => ({
  /** @returns {Promise<void>} Once started, or once turned down */
  start: () =>
    change(async () => {
      const started = await startGoalShown(goal);

      if (started) {
        toast('Started.', 'ok');
      }
    }, reload),
  /** @returns {Promise<void>} Once paused */
  pause: () => change(() => api.post(`/tasks/goals/${goal.id}/pause`), reload),
  /** @returns {Promise<void>} Once gone, or once turned down */
  remove: () =>
    change(async () => {
      const sure = await confirmDelete(goal);

      if (sure) {
        await api.del(`/tasks/goals/${goal.id}`);
      }
    }, reload),
});

/**
 * @param {{ goal: any, rights: ReturnType<typeof goalRights>, onAddTask: () => void, onEdit: () => void, onRemove: () => unknown }}
 * props - The goal, what the viewer may do, and how to add a task to it, change
 * it and delete it
 * @returns {Markup | false} The menu
 */
const GoalMenu = ({ goal, rights, onAddTask, onEdit, onRemove }) =>
  (rights.add || rights.edit) &&
  html`<${ActionMenu} label=${`Actions for goal ${goal.title}`}>
    ${
      rights.add &&
      html`<${RowAction}
        label="Add a task"
        title="Add a task"
        icon="plus"
        opensDialog=${true}
        onClick=${onAddTask}
      />`
    }
    ${
      rights.edit &&
      html`<${RowAction}
          label="Edit goal"
          title="Edit goal"
          icon="edit"
          opensDialog=${true}
          onClick=${onEdit}
        />
        <${RowAction}
          label="Delete goal"
          title="Delete goal"
          icon="trash"
          danger=${true}
          opensDialog=${true}
          onClick=${onRemove}
        />`
    }
  <//>`;

/**
 * @param {{ goal: any, project: any, onAddTask: () => void, onEdit: () => void, reload: () => unknown }}
 * props - The goal, its project, how to add a task to it and change it, and how
 * to read the page again
 * @returns {Markup} Start or Pause, and the rest in a menu
 */
export const GoalActions = ({ goal, project, onAddTask, onEdit, reload }) => {
  const rights = goalRights(goal, project);
  const { start, pause, remove } = goalChanges(goal, reload);
  const verb = goal.stage === 'paused' ? 'Resume' : 'Start';

  return html`<div class="row-actions control-row" data-size="small">
    ${
      rights.start &&
      goal.total > goal.done &&
      html`<${RowAction}
        label=${`${verb} ${goal.title}`}
        title=${verb}
        icon="play"
        labelled=${true}
        opensDialog=${true}
        onClick=${start}
      />`
    }
    ${
      rights.pause &&
      html`<${RowAction}
        label=${`Pause ${goal.title}`}
        title="Pause"
        icon="pause"
        labelled=${true}
        onClick=${pause}
      />`
    }
    <${GoalMenu}
      goal=${goal}
      rights=${rights}
      onAddTask=${onAddTask}
      onEdit=${onEdit}
      onRemove=${remove}
    />
  </div>`;
};
