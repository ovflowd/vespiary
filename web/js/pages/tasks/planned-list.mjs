/** The lists of the Planned tab: goals and tasks, or a board. */

import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { html } from '../../lib/html.mjs';
import { href, setQuery } from '../../lib/router.mjs';
import { Board } from './board.mjs';
import { BoardListed } from './boards.mjs';
import { Goals } from './goals.mjs';
import { FoldedAway, PlannedTable } from './planned-table.mjs';
import { groupsShown, plannedView } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * Why the list is empty.
 *
 * @param {{ filters: TaskFilters, data: any, noProjects: boolean }} props - The
 * filters, the page, and whether there is no project yet
 * @returns {Markup} The empty state
 */
const NothingPlanned = ({
  filters: { project, q, goal },
  data,
  noProjects,
}) => {
  const { show } = plannedView();

  if (project || q || goal || show !== 'open') {
    return html`<${Empty} title="No matching tasks">
      <button
        type="button"
        class="small"
        onClick=${() => setQuery({ project: null, q: null, goal: null, show: null, page: null })}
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
 * The tasks of no goal, under the goals. Goals alone are not an empty page.
 *
 * @param {{ planned: any, goals: any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }}
 * props - The loaded tasks and goals, the projects, the filters, and how to
 * open a task and its jobs
 * @returns {Markup | null} The heading and the table
 */
const Ungrouped = ({ planned, goals, ...shown }) => {
  const { data } = planned;

  if (!goals || !data) {
    return planned.loading || planned.data
      ? html`<${Listed} planned=${planned} ...${shown} />`
      : null;
  }

  if (goals.total + goals.finished === 0) {
    return html`<${Listed} planned=${planned} ...${shown} />`;
  }

  // What is folded away counts the tasks of goals too, as its list has them.
  const folded = {
    done: data.done + goals.grouped.done,
    leftOut: data.leftOut + goals.grouped.leftOut,
  };

  return html`${
      data.open > 0 &&
      html`<h2 class="goals-rest">No goal</h2>
        <${Listed} planned=${planned} ...${shown} bare=${true} />`
    } <${Folded} data=${folded} />`;
};

/**
 * @param {{ planned: any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void, bare?: boolean }}
 * props - The loaded tasks, the projects, the filters, how to open a task and
 * its jobs, and whether somebody else shows what is folded away
 * @returns {Markup} The board or the table
 */
const Listed = ({ planned, projects, filters, onOpen, onJobs, bare }) => {
  const { board, show, sort } = plannedView();
  const { data, loading, footer } = planned;
  // A step up or down could pass a task that a goal or the filter leaves out.
  const step = bare || filters.goal ? 'top' : true;

  if (!loading && !data) {
    return null;
  }

  if (data && !bare && isEmpty(data)) {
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
          ordered=${sort === 'order' && show === 'open' && step}
        />`
  }
  ${!bare && html`<${Folded} data=${data} />`}`;
};

/**
 * The goals above the tasks of none, or the board shown, or all tasks in one
 * list.
 *
 * @param {{ filters: TaskFilters, written: any, shown: { projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }, onAddTask: (goal: any) => void }}
 * props - The filters, the loaded tasks, goals and boards, what every list
 * takes, and how to add a task to a goal
 * @returns {Markup} The lists
 */
export const PlannedList = ({ filters, written, shown, onAddTask }) => {
  const { board, page, planned, goals } = written;

  if (board) {
    return html`<${BoardListed}
      key=${board.id}
      board=${board}
      page=${page}
      ...${shown}
    />`;
  }

  if (!groupsShown(filters)) {
    return html`<${Listed} planned=${planned} ...${shown} />`;
  }

  const actions = {
    open: shown.onOpen,
    jobs: shown.onJobs,
    addTask: onAddTask,
    /**
     * @param {any} goal - The goal to change
     * @returns {void}
     */
    edit: goal => written.setGoalDialog({ goal }),
    reload: written.reload,
  };

  return html`${
      goals.data &&
      html`<${Goals}
        data=${goals.data}
        project=${filters.project}
        projects=${shown.projects}
        actions=${actions}
      />`
    }
    <${ErrorNotice} error=${goals.error} retry=${goals.reload} />
    <${Ungrouped} planned=${planned} goals=${goals.data} ...${shown} />`;
};
