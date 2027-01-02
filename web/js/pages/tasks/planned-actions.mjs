import { ActionMenu } from '../../components/action-menu.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { startShown } from './start.mjs';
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

/**
 * @param {string} id - The unlinked task
 */
const makeIssue = async id => {
  const { preview } = await api.get(`/tasks/planned/${id}/issue`);
  const agreed = await confirmAction({
    title: 'Make an issue?',
    body: html`
      <p class="task-text">${preview.repository}</p>
      <p>
        ${preview.visibility === 'public' ? html`This repository is <strong>public</strong>. Anyone can read this issue.` : `This repository is ${preview.visibility}.`}
      </p>
      <p class="task-start-title">${preview.title}</p>
      <p class="task-text">${preview.body}</p>
    `,
    confirmLabel: 'Publish issue',
  });
  if (agreed) {
    await api.post(`/tasks/planned/${id}/issue`, {
      confirm: true,
      digest: preview.digest,
    });
    toast('Issue linked.', 'ok');
  }
};

/**
 * Whether marking a task done would start others: Undo cannot take a queued
 * job back.
 *
 * @param {any} task - A task
 * @returns {Promise<boolean>} True too when its goal cannot be read
 */
const startsOthers = async task => {
  if (!task.goalId) {
    return false;
  }

  try {
    const { goal } = await api.get(`/tasks/goals/${task.goalId}`);

    return (
      goal.stage === 'open' &&
      goal.tasks.some(
        (/** @type {any} */ other) =>
          other.stage === 'open' && other.needs?.includes(task.id)
      )
    );
  } catch {
    return true;
  }
};

/**
 * Only people who can steer the task may reopen it. Use the revision from
 * the write so Undo cannot overwrite a subsequent edit.
 * @param {any} task - Task as seen before the change
 * @param {string} stage - Requested stage
 * @param {()=>unknown} reload - Refresh after Undo
 * @param {{steer:boolean, confirmDone?:boolean}} options - May reopen tasks and whether to confirm a move to Done
 * @returns {Promise<boolean>} False where the person decided against it
 */
export async function updateStage(task, stage, reload, { steer, confirmDone }) {
  let starts = false;

  if (stage === 'done') {
    starts = await startsOthers(task);
  }

  if (starts || confirmDone) {
    const sure = await confirmAction({
      title: starts
        ? 'Mark as done? Tasks waiting for it then start.'
        : 'Mark as done?',
      body: html`<p class="task-start-title">${task.title}</p>`,
      confirmLabel: 'Mark as done',
    });

    if (!sure) {
      return false;
    }
  }

  const result = await api.patch(`/tasks/planned/${task.id}`, {
    revision: task.revision,
    stage,
  });
  if (stage === 'done' && steer && result.task?.stage === 'done') {
    toast('Task marked as done.', 'ok', async () => {
      await api.patch(`/tasks/planned/${task.id}`, {
        revision: result.task.revision,
        stage: 'open',
      });
      await reload();
    });
  }

  return true;
}

/** @typedef {[boolean, string, string, () => unknown]} Entry */
/** @typedef {{ up?: string, down?: string }} Beside */

/**
 * @param {any[]} tasks - Displayed tasks, in order
 * @param {any} task - One of them
 * @returns {Beside} The open tasks of its project it can move beside
 */
export const neighbours = (tasks, task) => {
  if (task.stage !== 'open') {
    return {};
  }

  const open = tasks.filter(
    item => item.stage === 'open' && item.projectId === task.projectId
  );
  const at = open.findIndex(item => item.id === task.id);
  return { up: open[at - 1]?.id, down: open[at + 1]?.id };
};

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
 * @param {{ task: any, rights: ReturnType<typeof taskRights>, ordered: boolean, beside: Beside, set: (stage: string) => unknown, move: (where: Record<string, string>) => unknown, take?: () => unknown }}
 * props - The task, what the viewer may do with it, whether the list is in
 * project order, the displayed tasks it can change places with, how to do it,
 * and how to take it off a
 * board filled by hand
 * @returns {Entry[]} The entries of its menu that apply, without editing
 */
const entries = ({ task, rights, ordered, beside, set, move, take }) => {
  const open = task.stage === 'open';
  const order = open && ordered && rights.steer;
  const up = rights.steer && beside.up;
  const down = rights.steer && beside.down;

  return /** @type {Entry[]} */ ([
    [open && rights.finish, 'check', 'Mark as done', () => set('done')],
    [order && !task.first, 'top', 'Move to top', () => move({ to: 'top' })],
    [Boolean(up), 'up', 'Move up', () => move({ before: String(up) })],
    [Boolean(down), 'down', 'Move down', () => move({ after: String(down) })],
    [open && rights.edit, 'close', 'Leave out', () => set('dropped')],
    [!open && rights.steer, 'refresh', 'Open again', () => set('open')],
    [Boolean(take), 'close', 'Take off this board', take],
  ]).filter(([shown]) => shown);
};

/**
 * The menu of a task, when the viewer may do anything besides reading it.
 *
 * @param {{ task: any, rights: ReturnType<typeof taskRights>, entries: Entry[], publish: () => unknown, onEdit: () => void, onJobs: () => void }}
 * props - The task, what the viewer may do, the entries that change it, and how
 * to edit it and list its jobs
 * @returns {Markup | false} The menu
 */
const TaskMenu = ({ task, rights, entries: rest, publish, onEdit, onJobs }) => {
  const editable = rights.edit && task.stage === 'open';

  return (
    (editable || rights.start || rights.publish || rest.length > 0) &&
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
      ${
        rights.start &&
        html`<${RowAction}
          label="Link a job"
          title="Link a job"
          icon="link"
          opensDialog=${true}
          onClick=${onJobs}
        />`
      }
      ${
        rights.publish &&
        html`<${RowAction}
          label="Make an issue"
          title="Make an issue"
          icon="plus"
          opensDialog=${true}
          onClick=${publish}
        />`
      }
      ${rest.map(entryButton)}
    <//>`
  );
};

/**
 * Start, and a menu with the rest of what the viewer may do with a task.
 *
 * @param {{ task: any, project: any, ordered?: boolean, beside?: Beside, onEdit: () => void, onJobs: () => void, reload: () => unknown, take?: () => unknown }}
 * props - The task, its project, how it can be moved, what it can change places
 * with in the list, how to edit it and list its
 * jobs, how to read the list again, and how to take it off a board filled by
 * hand
 * @returns {Markup} The buttons
 */
export const TaskActions = ({
  task,
  project,
  ordered = false,
  beside = {},
  onEdit,
  onJobs,
  reload,
  take,
}) => {
  const rights = taskRights(task, project);
  /**
   * @param {string} stage - Where the task goes
   * @returns {Promise<void>} Once it did
   */
  const set = stage =>
    change(() => updateStage(task, stage, reload, rights), reload);
  /**
   * @param {Record<string, string>} where - Where in the list
   * @returns {Promise<void>} Once it moved
   */
  const move = where =>
    change(() => api.post(`/tasks/planned/${task.id}/move`, where), reload);
  /**
   * Shows what the task says and queues its job.
   *
   * @returns {Promise<void>} Once queued, or once it was turned down
   */
  const start = () =>
    change(async () => {
      const started = await startShown(task.id);

      if (started) {
        toast('Started.', 'ok');
      }
    }, reload);
  /** @returns {Promise<void>} Once the publication dialog closes */
  const publish = () => change(() => makeIssue(task.id), reload);
  return html`${
      !task.personId &&
      task.startable &&
      rights.start &&
      html`<${RowAction}
        label=${`Start ${task.title}`}
        title="Start"
        icon="play"
        primary
        opensDialog=${true}
        onClick=${start}
      />`
    }
    <${TaskMenu}
      task=${task}
      rights=${rights}
      entries=${entries({ task, rights, ordered, beside, set, move, take })}
      publish=${publish}
      onEdit=${onEdit}
      onJobs=${onJobs}
    />`;
};
