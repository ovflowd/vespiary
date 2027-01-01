import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { putOnBoard } from './board-add.mjs';
import { projectsOf } from './boards.mjs';
import { isStarted } from './goal-actions.mjs';
import { JobsDialog } from './jobs-dialog.mjs';
import { PlannedList } from './planned-list.mjs';
import { TaskDialog } from './task-dialog.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * Reads a task whose card came without its text.
 *
 * @returns {{ opened: any, setOpened: (task: any) => void, open: (task: any) => Promise<void> }}
 * The task whose dialog is open, and how to open one
 */
const useOpened = () => {
  const [opened, setOpened] = useState(/** @type {any} */ (null));
  /**
   * The board leaves the texts out of its cards, so one is read to be opened.
   *
   * @param {any} task - A listed task
   */
  const open = async task => {
    if (task.body !== undefined) {
      setOpened(task);

      return;
    }

    try {
      const answer = await api.get(`/tasks/planned/${task.id}`);
      setOpened(answer.task);
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }
  };

  return { opened, setOpened, open };
};

/**
 * A task written while a board filled by hand shows is put on it.
 *
 * @param {any} board - The board shown, or null
 * @param {any} task - The task just written
 * @returns {Promise<void>} Once it is there, or the error shown
 */
const keepOnBoard = async (board, task) => {
  if (board?.membership !== 'added' || !board.editable) {
    return;
  }

  try {
    await putOnBoard(board, task.id);
  } catch (error) {
    toastError(/** @type {Error} */ (error));
  }
};

/**
 * @param {any} task - The task whose jobs to list
 * @returns {void}
 */
const listJobs = task => setQuery({ task: task.id });

/**
 * @param {any} page - A loaded page of tasks
 * @param {any[]} goals - The goals
 * @returns {any} It, with the name of each task's goal, and whether that was
 * started
 */
const named = (page, goals) => {
  if (!page.data?.tasks || goals.length === 0) {
    return page;
  }

  const byId = new Map(goals.map(goal => [goal.id, goal]));
  const tasks = page.data.tasks.map((/** @type {any} */ task) => {
    const goal = byId.get(task.goalId);

    return { ...task, goalName: goal?.title, goalStarted: isStarted(goal) };
  });

  return { ...page, data: { ...page.data, tasks } };
};

/**
 * The tasks somebody wrote down, and the dialogs of one.
 *
 * @param {{ filters: TaskFilters, written: any, projects?: any[], adding: any, onAdded: () => void, onAddTask: (goal: any) => void }}
 * props - The filters, the loaded tasks, goals and boards, the projects once
 * loaded, whether the add dialog is open or the goal it adds to, how to close
 * it, and how to open it for a goal
 * @returns {Markup} The list
 */
export const PlannedTasks = ({
  filters,
  written,
  projects,
  adding,
  onAdded,
  onAddTask,
}) => {
  const { opened, setOpened, open } = useOpened();
  const jobsOf = location.value.query.get('task');
  const list = projects ?? [];
  const { board, goals } = written;
  const known = goals.data?.goals ?? [];
  const page = named(written.page, known);
  const planned = named(written.planned, known);
  /** Closes whichever dialog is open. */
  const close = () => {
    setOpened(null);
    onAdded();
  };
  /**
   * Closes the dialog and reads what it wrote.
   *
   * @param {{ task: any }} answer - The stored task
   */
  const saved = async ({ task }) => {
    const added = !opened;
    close();

    if (added) {
      await keepOnBoard(board, task);
    }

    await written.reload();
  };
  const shown = { projects: list, filters, onOpen: open, onJobs: listJobs };

  return html`${
      (adding || opened) &&
      html`<${TaskDialog}
        task=${opened ?? undefined}
        goal=${adding?.id ? adding : undefined}
        projects=${opened ? list : projectsOf(board, list)}
        chosen=${filters.project}
        onClose=${close}
        onSaved=${saved}
      />`
    }
    ${
      jobsOf &&
      projects &&
      html`<${JobsDialog}
        key=${jobsOf}
        id=${jobsOf}
        projects=${list}
        onClose=${() => setQuery({ task: null })}
      />`
    }
    <${PlannedList}
      filters=${filters}
      written=${{ ...written, page, planned }}
      shown=${shown}
      onAddTask=${onAddTask}
    />`;
};
