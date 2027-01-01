import { useState } from 'preact/hooks';

import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href, location, setQuery } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { putOnBoard } from './board-add.mjs';
import { Board } from './board.mjs';
import { BoardListed, projectsOf } from './boards.mjs';
import { JobsDialog } from './jobs-dialog.mjs';
import { FoldedAway, PlannedTable } from './planned-table.mjs';
import { TaskDialog } from './task-dialog.mjs';
import { plannedView } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * Why the list is empty.
 *
 * @param {{ filters: TaskFilters, data: any, noProjects: boolean }} props - The
 * filters, the page, and whether there is no project yet
 * @returns {Markup} The empty state
 */
const NothingPlanned = ({ filters: { project, q }, data, noProjects }) => {
  const { show } = plannedView();

  if (project || q || show !== 'open') {
    return html`<${Empty} title="No matching tasks">
      <button
        type="button"
        class="small"
        onClick=${() => setQuery({ project: null, q: null, show: null, page: null })}
      >
        Reset filters
      </button>
    <//>`;
  }

  if (data.done || data.leftOut) {
    return html`<${Empty} title="No open tasks" />`;
  }

  return html`<${Empty} title="Nothing planned yet">
    <p>Write down what you want done, and start each task when you like.</p>
    ${
      noProjects &&
      html`<p>
        Import a project on the <a href=${href('/projects')}>Projects</a> page
        first.
      </p>`
    }
  <//>`;
};

/**
 * What the list leaves folded away. The board has a column for the done ones,
 * and a table narrowed to some state says nothing of the others.
 *
 * @param {{ data: any }} props - The page
 * @returns {Markup | false} The buttons that show them
 */
const Folded = ({ data }) => {
  const { board, show } = plannedView();

  return (
    (board || show === 'open') &&
    html`<${FoldedAway} data=${board ? { leftOut: data?.leftOut } : data} />`
  );
};

/**
 * @param {any} data - The page
 * @returns {boolean} Whether there is nothing to show
 */
const isEmpty = data => {
  // A board with nothing open still has its done column.
  if (plannedView().board) {
    return !data.open && !data.done;
  }

  return !data.total;
};

/**
 * @param {{ planned: any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }}
 * props - The loaded tasks, the projects, the filters, and how to open a task
 * and its jobs
 * @returns {Markup} The board or the table
 */
const Listed = ({ planned, projects, filters, onOpen, onJobs }) => {
  const { board, show, sort } = plannedView();
  const { data, loading, footer } = planned;

  if (!loading && !data) {
    return null;
  }

  if (data && isEmpty(data)) {
    return html`<${Card}
        ><${NothingPlanned}
          filters=${filters}
          data=${data}
          noProjects=${projects.length === 0}
        />${footer}<//
      ><${Folded} data=${data} />`;
  }

  const props = { planned, projects, onOpen, onJobs };

  return html`${
      board
        ? html`<${Board} ...${props} filters=${filters} />`
        : html`<${PlannedTable}
            ...${props}
            ordered=${sort === 'order' && show === 'open'}
          />`
    } <${Folded} data=${data} />`;
};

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
 * The tasks somebody wrote down, and the dialogs of one.
 *
 * @param {{ filters: TaskFilters, written: any, projects?: any[], adding: boolean, onAdded: () => void }}
 * props - The filters, the loaded tasks and boards, the projects once loaded,
 * whether the add dialog is open, and how to close it
 * @returns {Markup} The list
 */
export const PlannedTasks = ({
  filters,
  written,
  projects,
  adding,
  onAdded,
}) => {
  const { opened, setOpened, open } = useOpened();
  const jobsOf = location.value.query.get('task');
  const list = projects ?? [];
  const { board, page, planned } = written;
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
  ${
    board
      ? html`<${BoardListed}
          key=${board.id}
          board=${board}
          page=${page}
          ...${shown}
        />`
      : html`<${Listed} planned=${planned} ...${shown} />`
  }`;
};
