import { ActionMenu } from '../../components/action-menu.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { taskRights } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {() => Promise<unknown>} request - A change of a task
 * @param {() => unknown} reload - Reads the list again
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

/** @typedef {[boolean, string, string, () => unknown]} Entry */

/**
 * @param {Entry} entry - Whether it applies, its icon, words and action
 * @returns {Markup | false} The button
 */
const entryButton = ([shown, icon, words, onClick]) =>
  shown &&
  html`<${RowAction}
    label=${words}
    title=${words}
    icon=${icon}
    onClick=${onClick}
  />`;

/**
 * @param {{ task: any, rights: ReturnType<typeof taskRights>, set: (stage: string) => unknown, move: (to: string) => unknown }}
 * props - The task, what the viewer may do with it, and how to do it
 * @returns {Entry[]} The entries of its menu that apply, without editing
 */
const entries = ({ task, rights, set, move }) => {
  const open = task.stage === 'open';
  const order = open && rights.steer;

  return /** @type {Entry[]} */ ([
    [open && rights.finish, 'check', 'Mark as done', () => set('done')],
    [order && !task.first, 'top', 'Move to top', () => move('top')],
    [order && !task.first, 'up', 'Move up', () => move('up')],
    [order && !task.last, 'down', 'Move down', () => move('down')],
    [open && rights.edit, 'close', 'Leave out', () => set('dropped')],
    [!open && rights.steer, 'refresh', 'Open again', () => set('open')],
  ]).filter(([shown]) => shown);
};

/**
 * Start, and a menu with the rest of what the viewer may do with a task.
 *
 * @param {{ task: any, project: any, onEdit: () => void, reload: () => unknown }}
 * props - The task, its project, how to edit it and how to read the list again
 * @returns {Markup} The buttons
 */
export const TaskActions = ({ task, project, onEdit, reload }) => {
  const rights = taskRights(task, project);
  /**
   * @param {string} stage - Where the task goes
   * @returns {Promise<void>} Once it did
   */
  const set = stage =>
    change(
      () =>
        api.patch(`/tasks/planned/${task.id}`, {
          revision: task.revision,
          stage,
        }),
      reload
    );
  /**
   * @param {string} to - Where in the list
   * @returns {Promise<void>} Once it moved
   */
  const move = to =>
    change(() => api.post(`/tasks/planned/${task.id}/move`, { to }), reload);
  /**
   * Queues the task's job.
   *
   * @returns {Promise<void>} Once queued
   */
  const start = () =>
    change(async () => {
      await api.post(`/tasks/planned/${task.id}/start`, {
        revision: task.revision,
      });
      toast('Started.', 'ok');
    }, reload);
  const rest = entries({ task, rights, set, move });
  const editable = rights.edit && task.stage === 'open';

  return html`${
    task.startable &&
    rights.start &&
    html`<${RowAction}
      label=${`Start ${task.title}`}
      title="Start"
      icon="play"
      labelled=${true}
      onClick=${start}
    />`
  }
  ${
    (editable || rest.length > 0) &&
    html`<${ActionMenu} label=${`Actions for ${task.title}`}>
      ${
        editable &&
        html`<${RowAction}
          label="Edit"
          title="Edit"
          icon="edit"
          opensDialog=${true}
          onClick=${onEdit}
        />`
      }
      ${rest.map(entryButton)}
    <//>`
  }`;
};
