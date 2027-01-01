/** The boards somebody made: which is shown, and its tasks. */

import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { Icon } from '../../components/icons.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { TabBar } from '../../components/tab-bar.mjs';
import { TabPanel } from '../../components/tabs.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { AddToBoard } from './board-add.mjs';
import { BoardColumns } from './board-columns.mjs';
import {
  boardView,
  layoutOf,
  useBoardTasks,
  useBoards,
} from './board-data.mjs';
import { BoardDialog } from './board-dialog.mjs';
import { PlannedTable } from './planned-table.mjs';
import { SORTS } from './states.mjs';
import { useGoals } from './use-goals.mjs';
import { usePlanned } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * @param {any} board - A board, or null for all tasks
 * @param {any[]} projects - The projects
 * @returns {any[]} Those whose tasks it shows
 */
export const projectsOf = (board, projects) =>
  board?.projects
    ? projects.filter(({ id }) => board.projects.includes(id))
    : projects;

/**
 * @param {string} project - A project's name, or nothing for all
 * @param {any} board - A board, or null for all tasks
 * @param {any[]} projects - The projects
 * @returns {boolean} Whether the board can be narrowed to it
 */
const narrowsTo = (project, board, projects) =>
  !board?.projects ||
  projectsOf(board, projects).some(({ name }) => name === project);

/** The tab of the tasks that are on no board of anybody's making. */
export const EVERY_TASK = 'every-task';

/** What of the address is about one board, dropped with it. */
const OF_A_BOARD = { view: null, column: null, show: null, page: null };

/**
 * Shows a board, without a project filter it would show nothing under.
 *
 * @param {any} board - A board, or null for all tasks
 * @param {any[]} projects - The projects
 * @returns {void}
 */
const openBoard = (board, projects) => {
  const project = location.value.query.get('project') ?? '';
  setQuery({
    ...OF_A_BOARD,
    board: board?.id ?? null,
    ...(!narrowsTo(project, board, projects) && { project: null }),
  });
};

/**
 * The written tasks and the boards: those there are, the one shown, and the
 * page of tasks it or the list of all has.
 *
 * @param {TaskFilters} asked - The tab and the filters of the address
 * @param {any[] | undefined} projects - The projects, once loaded
 * @returns {{ boards: any[], error: Error | null, loaded: boolean, reloadBoards: () => Promise<void>, board: any, filters: TaskFilters, open: (board: any) => void, planned: any, page: any, goals: ReturnType<typeof useGoals>, dialog: string, setDialog: (dialog: string) => void, goalDialog: { goal?: any } | null, setGoalDialog: (dialog: { goal?: any } | null) => void, reload: () => Promise<unknown> }}
 * What the tab of the written tasks shows
 */
export const useWritten = (asked, projects) => {
  const wanted = asked.state === 'planned';
  const boards = useBoards(wanted);
  const id = location.value.query.get('board');
  const list = /** @type {any[]} */ (boards.data?.boards ?? []);
  const board = (wanted && list.find(item => item.id === id)) || null;
  // Until the boards are read, the page does not know which one it shows.
  const waiting = Boolean(wanted && id && boards.loading);
  // A pasted address may name a project the board does not have.
  const filters =
    projects && !narrowsTo(asked.project, board, projects)
      ? { ...asked, project: '' }
      : asked;
  const planned = usePlanned(filters, Boolean(board) || waiting);
  const onBoard = useBoardTasks(board, filters);
  const goals = useGoals(wanted, filters.project);
  const [dialog, setDialog] = useState('');
  const [goalDialog, setGoalDialog] = useState(
    /** @type {{ goal?: any } | null} */ (null)
  );

  return {
    boards: list,
    error: boards.error,
    loaded: Boolean(boards.data),
    reloadBoards: boards.reload,
    board,
    filters,
    /**
     * @param {any} next - The board to show, or null for all tasks
     * @returns {void}
     */
    open: next => openBoard(next, projects ?? []),
    planned,
    page: board ? onBoard : planned,
    goals,
    dialog,
    setDialog,
    goalDialog,
    setGoalDialog,
    /** @returns {Promise<unknown>} Once what shows is read again */
    reload: () =>
      Promise.all([planned.reload(), onBoard.reload(), goals.reload()]),
  };
};

/**
 * The boards as tabs, once somebody made one.
 *
 * @param {{ boards: any[], chosen: any, onOpen: (board: any) => void, onNew: () => void }}
 * props - The boards, the one shown, how to show another, and how to make one
 * @returns {Markup} The tabs
 */
export const BoardTabs = ({ boards, chosen, onOpen, onNew }) =>
  html`<${TabBar}
    label="Boards"
    value=${chosen?.id ?? EVERY_TASK}
    onChange=${(/** @type {string} */ id) => onOpen(boards.find(item => item.id === id) ?? null)}
    tabs=${[
      { id: EVERY_TASK, label: 'All tasks' },
      ...boards.map(({ id, name }) => ({ id, label: name })),
    ]}
    action=${may('request') ? { label: 'New board', icon: 'plus', onClick: onNew } : null}
  />`;

/**
 * The layout of a board, and what can be done with it.
 *
 * @param {{ board: any, onEdit: () => void, onAdd: () => void }} props - The
 * board, how to change it, and how to add tasks to it
 * @returns {Markup} The row
 */
export const BoardBar = ({ board, onEdit, onAdd }) =>
  html`<div class="row control-row top-actions" data-size="medium">
    <${FilterChips}
      label="View"
      value=${layoutOf(board) === 'board' ? 'board' : 'table'}
      onChange=${(/** @type {string} */ view) => setQuery({ view, page: null, column: null })}
      chips=${[
        { value: 'table', label: 'Table' },
        { value: 'board', label: 'Board' },
      ]}
    />
    <span class="spacer"></span>
    ${
      board.editable &&
      board.membership === 'added' &&
      html`<${ActionButton} opensDialog=${true} onClick=${onAdd}>
        <${Icon} name="plus" />Add to board
      <//>`
    }
    ${
      board.editable &&
      html`<${ActionButton}
        class="icon"
        label="Edit board"
        title="Edit board"
        opensDialog=${true}
        onClick=${onEdit}
      >
        <${Icon} name="edit" />
      <//>`
    }
  </div>`;

/**
 * @param {any} board - The board shown
 * @returns {Markup} Its column and sort choices, beside project and search
 */
export const boardFields = board => {
  const { sort, column } = boardView(board);

  return html`${
      layoutOf(board) === 'table' &&
      html`<${SelectField}
        label="Column"
        value=${column}
        onChange=${(/** @type {string} */ value) => setQuery({ column: value, page: null })}
        options=${[
          { value: '', label: 'All columns' },
          ...board.columns.map((/** @type {any} */ item) => ({
            value: item.id,
            label: item.name,
          })),
        ]}
      />`
    }
    <${SelectField}
      label="Sort"
      value=${sort}
      onChange=${(/** @type {string} */ value) => setQuery({ sort: value === SORTS[0].value ? null : value, page: null })}
      options=${SORTS}
    />`;
};

/**
 * @param {any} board - The board shown
 * @param {() => Promise<unknown>} reload - Reads it again
 * @returns {((task: any) => Promise<void>) | undefined} Takes a task off it,
 * for one filled by hand that the viewer may change
 */
const taking = (board, reload) => {
  if (board.membership !== 'added' || !board.editable) {
    return undefined;
  }

  return async task => {
    try {
      await api.del(`/tasks/boards/${board.id}/tasks/${task.id}`);
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }

    await reload();
  };
};

/**
 * What a board says about what it does not show.
 *
 * @param {{ board: any, data: any, filters: TaskFilters }} props - The board,
 * its tasks, and the project and search
 * @returns {Markup | false} The lines
 */
const BoardNotes = ({ board, data, filters: { project, q } }) => {
  const empty =
    board.membership === 'added' && data.total === 0 && !project && !q;

  return html`${
    empty &&
    html`<p class="muted small">
      Nothing is on this board
      yet.${board.editable ? ' Choose Add to board.' : ''}
    </p>`
  }
  ${
    data.unplaced > 0 &&
    html`<p class="muted small">
      ${plural(data.unplaced, 'open task')} in no column.
    </p>`
  }`;
};

/**
 * A step up or down swaps with the next open task of the project, which a
 * narrowed board may not show: the row would stay where it is.
 *
 * @param {any} board - The board
 * @param {any} data - Its tasks
 * @param {TaskFilters} filters - The project and the search
 * @returns {boolean | 'top'} How its table offers to move a task
 */
const movesOf = (board, data, { q }) => {
  const { sort, column } = boardView(board);
  const narrowed =
    board.membership === 'added' ||
    board.filter.person ||
    board.filter.q ||
    column ||
    q ||
    data.unplaced > 0;

  return sort === 'order' && (narrowed ? 'top' : true);
};

/**
 * @param {{ board: any, page: any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }}
 * props - The board, its tasks, the projects, the project and search, and how
 * to open a task and its jobs
 * @returns {Markup} Its columns or its table
 */
export const BoardListed = ({
  board,
  page,
  projects,
  filters,
  onOpen,
  onJobs,
}) => {
  const { data, loading, reload, footer } = page;
  const table = layoutOf(board) === 'table';

  if (!data) {
    return loading
      ? html`<${SkeletonCard} count=${3} label="Loading board" />`
      : null;
  }

  const take = taking(board, reload);
  const notes = html`<${BoardNotes} ...${{ board, data, filters }} />`;

  if (!table) {
    return html`${notes}<${BoardColumns}
        board=${board}
        data=${data}
        filters=${filters}
        cards=${{ projects, onOpen, onJobs, reload, take }}
      />`;
  }

  if (!loading && data.total === 0) {
    return html`${notes}<${Card}
        ><${Empty} title="No tasks here" />${footer}<//
      >`;
  }

  return html`${notes}<${PlannedTable}
      planned=${page}
      projects=${projects}
      columns=${board.columns}
      ordered=${movesOf(board, data, filters)}
      onOpen=${onOpen}
      onJobs=${onJobs}
      take=${take}
    />`;
};

/**
 * The tabs of the boards around what one of them shows, once somebody made one.
 *
 * @param {{ written: ReturnType<typeof useWritten>, children: Markup }}
 * props - The boards, and what the chosen one shows
 * @returns {Markup} It, under the tabs
 */
export const WithBoards = ({ written, children }) => {
  const { boards, board, open, setDialog } = written;

  if (boards.length === 0) {
    return children;
  }

  return html`<${BoardTabs}
      boards=${boards}
      chosen=${board}
      onOpen=${open}
      onNew=${() => setDialog('new')}
    />
    <${TabPanel} id=${board?.id ?? EVERY_TASK} class="stack">${children}<//>`;
};

/**
 * The layout of what is shown, and the buttons that belong to it.
 *
 * @param {{ written: ReturnType<typeof useWritten>, children: Markup }}
 * props - The boards, and the switch of the list of all tasks
 * @returns {Markup} The row
 */
export const ViewRow = ({ written, children }) => {
  const { board, boards, loaded, setDialog } = written;

  if (board) {
    return html`<${BoardBar}
      board=${board}
      onEdit=${() => setDialog('edit')}
      onAdd=${() => setDialog('add')}
    />`;
  }

  return html`<div class="row control-row top-actions" data-size="medium">
    ${children}
    <span class="spacer"></span>
    ${
      loaded &&
      boards.length === 0 &&
      may('request') &&
      html`<${ActionButton}
        opensDialog=${true}
        onClick=${() => setDialog('new')}
      >
        <${Icon} name="plus" />New board
      <//>`
    }
  </div>`;
};

/**
 * The form of a board, and the one that adds tasks to it.
 *
 * @param {{ written: ReturnType<typeof useWritten>, projects: any[] }}
 * props - The boards and the projects
 * @returns {Markup | false} The dialog that is open
 */
export const BoardDialogs = ({ written, projects }) => {
  const { board, dialog, setDialog, reloadBoards, reload, open } = written;

  if (dialog === 'add' && board) {
    return html`<${AddToBoard}
      board=${board}
      projects=${projectsOf(board, projects)}
      onClose=${() => {
        setDialog('');
        void reload();
      }}
    />`;
  }

  if (dialog !== 'new' && !(dialog === 'edit' && board)) {
    return false;
  }

  /**
   * @param {any} next - The board to show, or null for all tasks
   * @returns {Promise<void>} Once the boards are read and it shows
   */
  const finish = async next => {
    await reloadBoards();
    setDialog('');
    open(next);
  };

  return html`<${BoardDialog}
    board=${dialog === 'edit' ? board : undefined}
    projects=${projects}
    onClose=${() => setDialog('')}
    onSaved=${finish}
    onDeleted=${() => finish(null)}
  />`;
};
