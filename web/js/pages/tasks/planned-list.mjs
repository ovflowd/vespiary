import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { html } from '../../lib/html.mjs';
import { href, setQuery } from '../../lib/router.mjs';
import { BoardListed } from './boards.mjs';
import { Goals } from './goals.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * Why the list is empty.
 *
 * @param {{ filters: TaskFilters, noProjects: boolean }} props - The
 * filters and whether there is no project yet
 * @returns {Markup} The empty state
 */
const NothingPlanned = ({ filters: { project, q, goal }, noProjects }) => {
  if (project || q || goal) {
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
 * @param {{ filters: TaskFilters, written: any, shown: { named:(task:any)=>any, projects: any[], filters: TaskFilters, onOpen: (task: any) => void, onJobs: (task: any) => void }, onAddTask: (goal: any) => void }}
 * props - The filters, the loaded tasks, goals and boards, what every list
 * takes, and how to add a task to a goal
 * @returns {Markup} The lists
 */
export const PlannedList = ({ filters, written, shown, onAddTask }) => {
  const { board, page, planned, goals } = written;

  if (filters.state === 'issues') {
    return null;
  }
  if (filters.state === 'planned') {
    if (
      !board &&
      planned.data &&
      !planned.data.open &&
      !planned.data.done &&
      !planned.data.leftOut
    ) {
      return html`<${Card}
        ><${NothingPlanned}
          filters=${filters}
          noProjects=${!shown.projects.length}
      /><//>`;
    }
    return html`<${BoardListed}
      key=${board?.id}
      board=${board}
      page=${page}
      ...${shown}
    />`;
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
    <${ErrorNotice} error=${goals.error} retry=${goals.reload} /> `;
};
