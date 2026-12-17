import { Entry, KeyValues } from '../../components/key-values.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { Card, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DASH, dateTime, duration } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The name of a project, by id.
 *
 * @param {{ id: string }} props - The project id
 * @returns {Markup} Its name, or the id until it loaded
 */
const ProjectName = ({ id }) => {
  const project = useResource(
    signal => api.get(`/projects/${encodeURIComponent(id)}`, { signal }),
    [id]
  );

  return html`${project.data?.name ?? id}`;
};

/**
 * A time, or a dash when it has not happened.
 *
 * @param {{ at: number | null | undefined }} props - Milliseconds since the
 * epoch
 * @returns {Markup} The relative time, or a dash
 */
const MaybeTime = ({ at }) => (at ? html`<${Time} at=${at} />` : DASH);

/**
 * Agent, branch and node of a job.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The key-value pairs
 */
const WhereItRuns = ({ job }) =>
  html`<${Entry} term="Agent">
      ${job.provider}${job.model ? ` · ${job.model}` : ''}${job.accountId ? ` · ${job.accountId}` : ''}
    <//>
    <${Entry} term="Mode">${job.mode === 'ro' ? 'read-only' : 'read-write'}<//>
    <${Entry} term="Branch">
      ${job.branch ? html`<code>${job.branch}</code>` : DASH}${job.baseRef ? html` from <code>${job.baseRef}</code>` : null}
    <//>
    ${job.metadata?.worktree ? html`<${Entry} term="Worktree"><code>${job.metadata.worktree}</code><//>` : null}
    <${Entry} term="Node">
      ${job.leaseNode ?? job.nodeAffinity ?? DASH}${job.pid ? ` · pid ${job.pid}` : ''}
    <//>`;

/**
 * What a job is and where it runs.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The card
 */
export const JobDetails = ({ job }) =>
  html`<${Card} title="Details">
    <${KeyValues}>
      <${Entry} term="Project"><${ProjectName} id=${job.projectId} /><//>
      <${Entry} term="Kind">
        ${job.kind}${job.parentId ? html` of <a href=${href(`/jobs/${job.parentId}`)}>${job.parentId}</a>` : null}
      <//>
      ${
        job.metadata?.rerunOf
          ? html`<${Entry} term="Rerun of"
              ><a href=${href(`/jobs/${job.metadata.rerunOf}`)}
                ><code>${job.metadata.rerunOf}</code></a
              ><//
            >`
          : null
      }
      <${WhereItRuns} job=${job} />
      <${Entry} term="Priority">
        ${job.priority}${job.position ? ` · #${job.position} in queue` : ''}
      <//>
      <${Entry} term="Attempts">${job.attempts} of ${job.maxAttempts}<//>
      ${job.labels?.length ? html`<${Entry} term="Labels">${job.labels.join(', ')}<//>` : null}
    <//>
  <//>`;

/**
 * When a job was created, started and finished, and how it ended.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The card
 */
export const JobTimeline = ({ job }) => {
  const ran = job.startedAt
    ? (job.finishedAt ?? Date.now()) - job.startedAt
    : null;

  return html`<${Card} title="Timeline">
    <${KeyValues}>
      <${Entry} term="Created"
        >${dateTime(job.createdAt)} by ${job.createdBy}<//
      >
      <${Entry} term="Started"><${MaybeTime} at=${job.startedAt} /><//>
      <${Entry} term="Finished"><${MaybeTime} at=${job.finishedAt} /><//>
      <${Entry} term="Run time">${duration(ran)}<//>
      ${job.exitCode === null ? null : html`<${Entry} term="Exit code">${job.exitCode}<//>`}
      ${job.availableAt && job.state === 'queued' ? html`<${Entry} term="Retry after"><${Time} at=${job.availableAt} /><//>` : null}
    <//>
    ${
      job.resultSummary
        ? html`<hr />
            <${Markdown} class="small" text=${job.resultSummary} />`
        : null
    }
  <//>`;
};
