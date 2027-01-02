/** Adding tasks to a board filled by hand. */

import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toastError } from '../../lib/toast.mjs';
import { IssuePicker, addIssueTask } from './issue-dialog.mjs';
import { Picker } from './picker.mjs';
import { IssueLink } from './task-meta.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {any} board - A board filled by hand
 * @param {string} task - A task
 * @returns {Promise<unknown>} Once it is on it
 */
export const putOnBoard = (board, task) =>
  api.post(`/tasks/boards/${board.id}/tasks`, { task });

/**
 * @param {any} board - A board filled by hand
 * @returns {(project: string, issue: any) => Promise<void>} Puts the task of an
 * issue on it, adding the task first when there is none
 */
const addIssueTo = board => async (project, issue) => {
  let id = issue.taskId;

  if (!id) {
    const task = await addIssueTask(project, issue);
    id = task.id;
  }

  await putOnBoard(board, id);
};

/** @returns {boolean} That no issue counts as added already */
const neverAdded = () => false;

/**
 * How the open issues behave on a board filled by hand. An issue with a task
 * may still not be on the board, so each can be added.
 *
 * @param {any} board - A board filled by hand
 * @returns {{ add: (project: string, issue: any) => Promise<void>, has: () => boolean }}
 * What adding an issue does, and that none counts as added
 */
export const issuesOnto = board => ({
  add: addIssueTo(board),
  has: neverAdded,
});

/**
 * @param {{ board: any, projects: any[] }} props - The board and the projects
 * @returns {Markup} The open tasks not on it, a page at a time
 */
const OpenTasks = ({ board, projects }) => {
  const [added, setAdded] = useState(() => new Set());
  /**
   * @param {string} q - The search
   * @param {number} page - Which page
   * @param {AbortSignal} signal - Gives up with the dialog
   * @returns {Promise<{ items: any[], more: boolean }>} Tasks to add
   */
  const load = async (q, page, signal) => {
    const query = new URLSearchParams({ q, page: String(page) });
    const answer = await api.get(
      `/tasks/boards/${board.id}/candidates?${query}`,
      { signal }
    );

    return { items: answer.tasks, more: answer.more };
  };
  /** @param {any} task - The task to add */
  const add = async task => {
    try {
      await putOnBoard(board, task.id);
      setAdded(known => new Set(known).add(task.id));
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }
  };

  return html`<${Picker}
    label="Search tasks"
    placeholder="Title or text"
    load=${load}
    empty="No open tasks to add"
    row=${(/** @type {any} */ task) =>
      html`<li key=${task.id}>
        <${IssueLink} task=${task} />
        <span class="truncate">${task.title}</span>
        <span class="muted small">
          ${projects.find(item => item.id === task.projectId)?.name}
        </span>
        ${
          added.has(task.id)
            ? html`<${Badge}>Added<//>`
            : html`<button
                type="button"
                class="small ghost"
                aria-label=${`Add ${task.title}`}
                onClick=${() => add(task)}
              >
                Add
              </button>`
        }
      </li>`}
  />`;
};

/**
 * Adds tasks there are, or open issues, to a board.
 *
 * @param {{ board: any, projects: any[], onClose: () => void }} props - The
 * board, its projects, and how to close
 * @returns {Markup} The dialog
 */
export const AddToBoard = ({ board, projects, onClose }) => {
  const [from, setFrom] = useState('tasks');

  return html`<${Modal}
    open=${true}
    title=${`Add tasks to ${board.name}`}
    size="md"
    onClose=${onClose}
  >
    <${FilterChips}
      label="Add from"
      value=${from}
      onChange=${setFrom}
      chips=${[
        { value: 'tasks', label: 'Tasks' },
        { value: 'issues', label: 'Open issues' },
      ]}
    />
    ${
      from === 'tasks'
        ? html`<${OpenTasks} board=${board} projects=${projects} />`
        : html`<${IssuePicker}
            projects=${projects}
            chosen=""
            ...${issuesOnto(board)}
          />`
    }
  <//>`;
};
