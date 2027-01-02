/** The boards somebody made: which is shown, and its tasks. */

import { useState } from 'preact/hooks';

import { SkeletonCard } from '../../components/skeleton.mjs';
import { Tabs } from '../../components/tabs.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { AddToBoard } from './board-add.mjs';
import { BoardColumns } from './board-columns.mjs';
import { useBoardTasks, useBoards, useBoardView } from './board-data.mjs';
import { BoardMenu, BoardPopover, NewBoard } from './board-menu.mjs';
/** @import {Panel} from './board-menu.mjs' */
import { BOARD, DONE } from './states.mjs';
import { useGoal, useGoals } from './use-goals.mjs';
import { taskSort, usePlanned } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters, useTasks } from './use-tasks.mjs' */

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
  const query = location.value.query;
  const project = query.get('project') ?? '';
  setQuery({
    ...OF_A_BOARD,
    state: null,
    ...(query.has('state') && query.get('state') !== 'planned' && { q: null }),
    task: null,
    goal: null,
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
 * @returns {{ boards: any[], error: Error | null, reloadBoards: () => Promise<void>, board: any, filters: TaskFilters, open: (board: any) => void, planned: any, page: any, goals: ReturnType<typeof useGoals>, dialog: string, setDialog: (dialog: string) => void, goalDialog: { goal?: any } | null, setGoalDialog: (dialog: { goal?: any } | null) => void, reload: () => Promise<unknown> }}
 * What the tab of the written tasks shows
 */
export const useWritten = (asked, projects) => {
  const wanted = asked.state === 'planned';
  const boards = useBoards();
  const id = location.value.query.get('board');
  const list = /** @type {any[]} */ (boards.data?.boards ?? []);
  const board = useBoardView(
    (wanted && list.find(item => item.id === id)) || null,
    boards.reload
  );
  // Until the boards are read, the page does not know which one it shows.
  const waiting = Boolean(wanted && id && boards.loading);
  // A pasted address may name a project the board does not have.
  const filters =
    projects && !narrowsTo(asked.project, board, projects)
      ? { ...asked, project: '' }
      : asked;
  const planned = usePlanned(filters, !wanted || Boolean(board) || waiting);
  const onBoard = useBoardTasks(board, filters);
  const goals = useGoals(true, filters.project);
  const [dialog, setDialog] = useState('');
  const [goalDialog, setGoalDialog] = useState(
    /** @type {{ goal?: any } | null} */ (null)
  );

  return {
    boards: list,
    error: boards.error,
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
 * @param {{written:ReturnType<typeof useWritten>,issues:ReturnType<typeof useTasks>,value:string}} props - The lists and the current tab
 * @returns {Markup} The boards and nonempty lists
 */
export const BoardTabs = ({ written, issues, value }) => {
  const { boards, board, open } = written;
  const tabs = tabsOf(written, issues, value);
  /** @param {string} id - The selected tab */
  const choose = id => {
    if (id === 'issues' || id === 'goals') {
      setQuery({
        ...OF_A_BOARD,
        board: null,
        state: id,
        task: null,
        goal: null,
        q: null,
      });
    } else {
      open(boards.find(item => item.id === id) ?? null);
    }
  };
  return html`<div class="task-tabs">
    <div class="tab-bar">
      <${Tabs} label="Boards" value=${value} onChange=${choose} tabs=${tabs} />
      ${may('request') && html`<${NewBoard} written=${written} />`}
    </div>
    ${board && html`<span class="board-menu"><${BoardPopover} key=${board.id + board.editable} label="Board options" icon="down">${(/** @type {Panel} */ panel) => html`<${BoardMenu} written=${written} panel=${panel} />`}<//></span>`}
  </div>`;
};

/**
 * @param {any} board - The board shown
 * @param {() => Promise<unknown>} reload - Reads it again
 * @returns {((task: any) => Promise<void>) | undefined} Takes a task off it,
 * for one filled by hand that the viewer may change
 */
const taking = (board, reload) => {
  if (board?.membership !== 'added' || !board.editable) {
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
 * A narrowed board offers a move to the top. Other tables in project order
 * also let a task move beside a displayed neighbour.
 *
 * @param {any} board - The board
 * @param {any} data - Its tasks
 * @param {TaskFilters} filters - The project and the search
 * @returns {boolean | 'top'} How its table offers to move a task
 */
const movesOf = (board, data, { q, goal }) => {
  const sort = board?.sort ?? taskSort();
  const narrowed =
    board?.filters?.preview ||
    board?.membership === 'added' ||
    Object.values(board?.filter ?? {}).some(Boolean) ||
    q ||
    goal ||
    data.unplaced > 0;

  return sort === 'order' && (narrowed ? 'top' : true);
};

/**
 * @param {{ board: any, page: any, goals:any[], named:(task:any)=>any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }}
 * props - The board, its tasks, the projects, the project and search, and how
 * to open a task and its jobs
 * @returns {Markup} Its columns or its table
 */
export const BoardListed = ({
  board,
  page,
  goals,
  named,
  projects,
  filters,
  onOpen,
  onJobs,
}) => {
  const { data, loading, reload } = page;
  const goalId = board?.filter.goal;
  const missing =
    goalId && goalId !== 'none' && !goals.some(goal => goal.id === goalId);
  const extra = useGoal(missing ? goalId : '');
  const visible =
    missing && extra.data?.goal ? [...goals, extra.data.goal] : goals;

  if (!data) {
    return loading
      ? html`<${SkeletonCard} count=${3} label="Loading board" />`
      : null;
  }

  const take = taking(board, reload);
  const notes = board && html`<${BoardNotes} ...${{ board, data, filters }} />`;
  return html`${notes}<${BoardColumns}
      board=${board}
      data=${board ? data : allGroups(data)}
      filters=${filters}
      ordered=${movesOf(board, data, filters)}
      cards=${{ named, goals: visible, projects, destinations: projectsOf(board, projects), onOpen, onJobs, reload, take }}
    />`;
};

/**
 * @param {any} data - Open tasks and stage totals
 * @returns {any} The same shape as a saved board
 */
const allGroups = data => ({
  columns: [
    ...BOARD.map(({ id, label, states }) => ({
      id,
      name: label,
      states,
      total: data.columns?.[id] ?? 0,
    })),
    { id: DONE.id, name: DONE.label, states: ['done'], total: data.done ?? 0 },
    {
      id: 'left-out',
      name: 'Left out',
      states: ['left-out'],
      total: data.leftOut ?? 0,
    },
  ],
  tasks: data.tasks.map((/** @type {any} */ task) => ({
    ...task,
    // Landed work stays active until its task is settled.
    columnId:
      task.state === 'done'
        ? 'active'
        : BOARD.find(group => group.states.includes(task.state))?.id,
  })),
});

/**
 * Add tasks to a hand-filled board.
 *
 * @param {{ written: ReturnType<typeof useWritten>, projects: any[] }}
 * props - The boards and the projects
 * @returns {Markup | false} The dialog that is open
 */
export const BoardDialogs = ({ written, projects }) => {
  const { board, dialog, setDialog, reload } = written;

  if (dialog === 'add' && board?.editable && board.membership === 'added') {
    return html`<${AddToBoard}
      board=${board}
      projects=${projectsOf(board, projects)}
      onClose=${() => {
        setDialog('');
        void reload();
      }}
    />`;
  }

  return false;
};

/**
 * @param {ReturnType<typeof useWritten>} written - Boards, tasks and goals
 * @param {ReturnType<typeof useTasks>} issues - The issue list
 * @param {string} value - Keep a filtered tab while selected
 * @returns {any[]} Visible tabs
 */
const tabsOf = ({ boards, planned, goals }, issues, value) => {
  const { total: openGoals, finished, needsYou } = goals.data ?? {};
  const { total: issueTotal, counts } = issues.data ?? {};
  const tabs = [
    {
      id: EVERY_TASK,
      label: 'All tasks',
      icon: 'table',
      count: planned.data?.columns?.['needs-you'],
    },
    ...boards.map(item => ({
      id: item.id,
      label: html`<${TruncatedText} text=${item.name} toggleOnClick=${false}
        ><span class="task-tab-name">${item.name}</span><//
      >`,
      icon: item.layout === 'table' ? 'table' : 'layers',
      count: item.needsYou,
    })),
  ];
  const discovered = [
    {
      visible: openGoals || finished || goals.error,
      tab: { id: 'goals', label: 'Goals', icon: 'flag', count: needsYou },
    },
    {
      visible: issueTotal || issues.error,
      tab: {
        id: 'issues',
        label: 'Issues',
        icon: 'hash',
        count: counts?.['needs-attention'],
      },
    },
  ];
  for (const { visible, tab } of discovered) {
    if (visible || value === tab.id) {
      tabs.push(tab);
    }
  }
  return tabs;
};
