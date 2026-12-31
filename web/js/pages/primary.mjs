import { Notice } from '../components/notice.mjs';
import { SkeletonText } from '../components/skeleton.mjs';
import { DataTable } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { StateBadge } from '../components/ui/state-badge.mjs';
import { Time } from '../components/ui/time.mjs';
import { api } from '../lib/api.mjs';
import { dateTime, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useResource } from '../lib/use-resource.mjs';

/** @import { Markup } from '../types.d.ts' */

/** How often the page reads this node's copy again. */
const REFRESH_MS = 15000;

const COLUMNS = ['Job', 'Project', 'State', 'Priority', 'On this node'];

/**
 * How old the copy is, or since when the primary is silent.
 *
 * @param {{ view: any }} props - `GET /cluster/primary-view`, with a copy
 * @returns {Markup} The line above the jobs
 */
const Age = ({ view }) =>
  view.stale
    ? html`<${Notice} tone="warn" role="status">
        The primary has not answered since ${dateTime(view.answeredAt)}. This is
        what it sent last.
      <//>`
    : html`<p class="muted">
        From the primary, as of ${dateTime(view.answeredAt)}${' '} (<${Time}
          at=${view.answeredAt}
        />).
      </p>`;

/**
 * One job of the primary. It has no link: this node cannot open it.
 *
 * @param {{ job: any, project: string }} props - The job and its project's name
 * @returns {Markup} The row
 */
const JobRow = ({ job, project }) =>
  html`<tr>
    <td>
      ${
        job.title ??
        html`<span class="muted"
          >${sentenceCase(job.kind)} job, title not sent</span
        >`
      }
    </td>
    <td data-label="Project">${project}</td>
    <td>
      <${StateBadge} state=${job.state} startedAt=${job.startedAt} />
    </td>
    <td data-label="Priority">${job.priority}</td>
    <td data-label="On this node">${job.here ? 'Yes' : 'No'}</td>
  </tr>`;

/**
 * The jobs of the copy, or why there are none.
 *
 * @param {{ view: any }} props - `GET /cluster/primary-view`
 * @returns {Markup} The content below the header
 */
const Copy = ({ view }) => {
  const { copy } = view;

  if (!copy) {
    return html`<${Empty} title="Nothing from the primary yet">
      <p>This node asks ${view.primary} once a minute.</p>
    <//>`;
  }

  const names = new Map(
    copy.projects.map((/** @type {any} */ p) => [p.id, p.name])
  );

  return html`<${Age} view=${view} />
    ${copy.cut && html`<p class="muted">Some jobs are left out: there are too many to keep here.</p>`}
    ${
      copy.jobs.length
        ? html`<${DataTable}
            caption="Jobs on the primary"
            columns=${COLUMNS}
            class="table-wrap stacked-table"
            card
          >
            ${copy.jobs.map((/** @type {any} */ job) => html`<${JobRow} key=${job.id} job=${job} project=${names.get(job.projectId)} />`)}
          <//>`
        : html`<${Empty} title="No jobs">
            <p>
              This node has run nothing of the primary's projects this week.
            </p>
          <//>`
    }`;
};

/**
 * What a satellite's primary last sent about its projects and jobs, to look at
 * while it is away. Nothing here can be changed.
 *
 * @returns {Markup} The page
 */
export const PrimaryPage = () => {
  const view = useResource(
    signal => api.get('/cluster/primary-view', { signal }),
    [],
    { intervalMs: REFRESH_MS }
  );

  return html`<${PageHeader}
      title="Primary"
      description="Projects and jobs as the primary last sent them to this node. Read only."
    />
    ${view.error && html`<${ErrorNotice} error=${view.error} retry=${view.reload} />`}
    ${view.data ? html`<${Copy} view=${view.data} />` : view.loading && html`<${SkeletonText} />`}`;
};
