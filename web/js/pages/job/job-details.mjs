import { Entry, KeyValues } from '../../components/key-values.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { Timeline } from '../../components/timeline.mjs';
import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DASH, dateTime, duration } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** @import { Markup, TimelineEntry, TimelineKind } from '../../types.d.ts' */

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
        ${job.kind}${job.parentId ? html` of <a href=${href(jobPath(job.parentId))}>${job.parentId}</a>` : null}
      <//>
      ${
        job.metadata?.rerunOf
          ? html`<${Entry} term="Rerun of"
              ><a href=${href(jobPath(job.metadata.rerunOf))}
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

/** How a finished job's last entry reads, by its state. */
const ENDINGS = /** @type {Record<string, [TimelineKind, string]>} */ ({
  succeeded: ['finished', 'Finished'],
  failed: ['failed', 'Failed'],
  cancelled: ['cancelled', 'Cancelled'],
  parked: ['parked', 'Parked'],
});

/**
 * When a job was created, started and finished, and when it is retried, as
 * timeline entries in that order.
 *
 * @param {any} job - The job
 * @param {number} [now] - The time now, for the run time of a running job
 * @returns {TimelineEntry[]} The entries
 */
export const jobTimeline = (job, now = Date.now()) => {
  const ran = job.startedAt ? (job.finishedAt ?? now) - job.startedAt : null;
  const exit =
    job.exitCode === null || job.exitCode === undefined
      ? null
      : `exit code ${job.exitCode}`;
  /** @type {TimelineEntry[]} */
  const entries = [
    {
      key: 'created',
      at: job.createdAt,
      kind: 'queued',
      label: 'Created',
      text: `By ${job.createdBy}`,
      // The date stays in view, as before the timeline: the relative time on
      // the left alone would leave it to a tooltip.
      note: dateTime(job.createdAt),
    },
  ];

  if (job.startedAt) {
    entries.push({
      key: 'started',
      at: job.startedAt,
      kind: 'started',
      label: 'Started',
      // A resumed job keeps the start of its last run while it waits again.
      note:
        job.state === 'running' ? `Running for ${duration(ran)}` : undefined,
    });
  }

  if (job.finishedAt) {
    const [kind, label] = ENDINGS[job.state] ?? ['other', 'Finished'];
    entries.push({
      key: 'finished',
      at: job.finishedAt,
      kind,
      label,
      note: [ran === null ? null : `Ran for ${duration(ran)}`, exit]
        .filter(Boolean)
        .join(' · '),
    });
  }

  if (job.availableAt && job.state === 'queued') {
    entries.push({
      key: 'retry',
      at: job.availableAt,
      kind: 'requeued',
      label: 'Retries',
      note: exit ? `The last attempt ended with ${exit}` : undefined,
    });
  }

  return entries;
};

/**
 * When a job was created, started and finished, and how it ended.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The card
 */
export const JobTimeline = ({ job }) =>
  html`<${Card} title="Timeline">
    <${Timeline} label="What happened to the job" entries=${jobTimeline(job)} />
    ${
      job.resultSummary
        ? html`<hr />
            <${Markdown} class="small" text=${job.resultSummary} />`
        : null
    }
  <//>`;
