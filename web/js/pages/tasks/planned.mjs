import { useState } from 'preact/hooks';

import { safeHref } from '../../components/markdown/urls.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { href, jobPath, setQuery } from '../../lib/router.mjs';
import { TaskActions } from './planned-actions.mjs';
import { TaskDialog } from './task-dialog.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/** How each state reads. */
const STATES = /** @type {Record<string, [string, Tone]>} */ ({
  todo: ['To do', 'neutral'],
  queued: ['Queued', 'info'],
  running: ['Running', 'info'],
  review: ['In review', 'info'],
  landing: ['Landing', 'info'],
  'needs-you': ['Needs you', 'warn'],
  done: ['Done', 'ok'],
  'left-out': ['Left out', 'neutral'],
});

/**
 * What a row says under its title: why it waits, who does it, its issue and
 * its job.
 *
 * @param {{ task: any }} props - The task
 * @returns {Markup} The line
 */
const TaskMeta = ({ task: { reason, personId, issue, workId } }) => {
  const people = usePeople(Boolean(personId));
  const who =
    personId === me() ? 'You' : (people?.get(personId)?.name ?? 'A person');

  return html`<div class="queue-job-meta small muted">
    ${reason && html`<span>${reason}</span>`}
    ${personId && html`<span>${who} ${who === 'You' ? 'do' : 'does'} it</span>`}
    ${
      issue &&
      html`<a
        href=${safeHref(issue.url)}
        target="_blank"
        rel="noopener noreferrer"
        >Issue #${issue.key}</a
      >`
    }
    ${workId && html`<a href=${href(jobPath(workId))}>Open job</a>`}
  </div>`;
};

/**
 * One task.
 *
 * @param {{ task: any, project: any, onOpen: () => void, reload: () => unknown }}
 * props - The task, its project, how to open it and how to read the list again
 * @returns {Markup} The table row
 */
const PlannedRow = ({ task, project, onOpen, reload }) => {
  const [words, tone] = STATES[task.state] ?? [task.state, 'neutral'];

  return html`<tr>
    <td class="job-title">
      <div class="job-line">
        <button type="button" class="task-name" onClick=${onOpen}>
          ${task.title}
        </button>
      </div>
      <${TaskMeta} task=${task} />
    </td>
    <td class="nowrap"><${Badge} tone=${tone}>${words}<//></td>
    <td class="job-project">
      <${ProjectLink} project=${project} fallback=${task.projectId} />
    </td>
    <td class="actions-cell">
      <div class="row-actions control-row" data-size="small">
        <${TaskActions}
          task=${task}
          project=${project}
          onEdit=${onOpen}
          reload=${reload}
        />
      </div>
    </td>
  </tr>`;
};

/**
 * Why the list is empty.
 *
 * @param {{ filters: TaskFilters, noProjects: boolean }} props - The filters,
 * and whether there is no project yet
 * @returns {Markup} The empty state
 */
const NothingPlanned = ({ filters: { project, q }, noProjects }) => {
  if (project || q) {
    return html`<${Empty} title="No matching tasks">
      <button
        type="button"
        class="small"
        onClick=${() => setQuery({ project: null, q: null, page: null })}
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
 * The tasks somebody wrote down, in their order, and the dialog of one.
 *
 * @param {{ filters: TaskFilters, planned: any, projects?: any[], adding: boolean, onAdded: () => void }}
 * props - The filters, the loaded tasks, the projects once loaded, whether the
 * add dialog is open, and how to close it
 * @returns {Markup} The table
 */
export const PlannedTasks = ({
  filters,
  planned,
  projects,
  adding,
  onAdded,
}) => {
  const [opened, setOpened] = useState(/** @type {any} */ (null));
  const { data, loading, footer, reload } = planned;
  const list = projects ?? [];
  /** Closes whichever dialog is open. */
  const close = () => {
    setOpened(null);
    onAdded();
  };
  /** Closes the dialog and reads what it wrote. */
  const saved = () => {
    close();
    void reload();
  };

  return html`${
    (adding || opened) &&
    html`<${TaskDialog}
      task=${opened ?? undefined}
      projects=${list}
      chosen=${filters.project}
      onClose=${close}
      onSaved=${saved}
    />`
  }
  ${
    data && !data.tasks.length
      ? html`<${Card}
          ><${NothingPlanned}
            filters=${filters}
            noProjects=${projects?.length === 0}
          />${footer}<//
        >`
      : (loading || data) &&
        html`<${DataTable}
          class="card flush table-wrap stacked-table task-table planned-table"
          card=${loading}
          detail
          busy=${loading}
          footer=${footer}
          caption="Planned tasks"
          columns=${['Task', 'State', 'Project', ACTIONS_COLUMN]}
        >
          ${data?.tasks.map(
            (/** @type {any} */ task) =>
              html`<${PlannedRow}
                key=${task.id}
                task=${task}
                project=${list.find(item => item.id === task.projectId)}
                onOpen=${() => setOpened(task)}
                reload=${reload}
              />`
          )}
        <//>`
  }`;
};
