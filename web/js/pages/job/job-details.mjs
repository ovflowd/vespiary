import { JobCheckRuns } from '../../components/check-history.mjs';
import { RelatedRunAgain } from '../../components/job-actions.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { LongValue } from '../../components/long-value.mjs';
import { JobModelButton } from '../../components/model-picker.mjs';
import { PagingFooter, useWindowedList } from '../../components/paging.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { RelationEvents } from '../../components/relations.mjs';
import { ReviewCommit } from '../../components/review-rounds.mjs';
import { Timeline } from '../../components/timeline.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { Card } from '../../components/ui/card.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { actorText } from '../../lib/actors.mjs';
import { api } from '../../lib/api.mjs';
import {
  bytes,
  DASH,
  dateTime,
  duration,
  sentenceCase,
} from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { cpuRows } from '../../lib/job-cpu.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { madeCommits } from './changes.mjs';
import { JobAccount, loadAccount } from './job-account.mjs';
import { JobReport } from './job-report.mjs';

/** @import { Project } from '../../components/project-link.mjs' */
/** @import { Markup, TimelineEntry, TimelineKind } from '../../types.d.ts' */

/**
 * The record a loader finds, or null until it loaded or when it could not.
 *
 * @param {string | null} id - The id, or null for none
 * @param {(id: string, signal: AbortSignal) => Promise<any>} load - Reads
 * the item
 * @returns {any} The record
 */
const useItem = (id, load) => {
  const item = useResource(
    signal =>
      id ? load(encodeURIComponent(id), signal) : Promise.resolve(null),
    [id]
  );

  return item.data ?? null;
};

/**
 * Reads a project.
 *
 * @param {string} id - The encoded id
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any>} The project
 */
const loadProject = (id, signal) => api.get(`/projects/${id}`, { signal });

/**
 * Reads a node.
 *
 * @param {string} id - The encoded id
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any>} The node
 */
const loadNode = (id, signal) => api.get(`/nodes/${id}`, { signal });

/**
 * The node a job runs or ran on: its name, linking to the Nodes page, with its
 * id in a tooltip, and the agent's pid.
 *
 * @param {{ id: string | null, name: string | null, pid?: number | null }}
 * props - The node's id, its name when known, and the pid
 * @returns {Markup} The node
 */
export const NodeName = ({ id, name, pid }) => {
  if (!id) {
    return DASH;
  }

  const pidText = pid ? html`<span class="muted"> · pid ${pid}</span>` : null;
  if (!name) {
    return html`<code>${id}</code>${pidText}`;
  }

  return html`<${Tooltip} content=${name === id ? null : `Node id ${id}`}>
      <a href=${href('/nodes')}>${name}</a> <//
    >${pidText}`;
};

/**
 * A reading, with its limit when there is one. Without either the row is left
 * out.
 *
 * @param {{ term: string, of: (number | null | undefined)[], text: (value: any) => string }}
 * props - The row's name, the reading and its limit, and how a value reads
 * @returns {Markup} The row, or nothing
 */
const Used = ({ term, of, text }) => {
  const known = of.findLastIndex(value => typeof value === 'number') + 1;
  return (
    known > 0 &&
    html`<${Entry} term=${term}
      >${of
        .slice(0, known)
        .map(value => (typeof value === 'number' ? text(value) : DASH))
        .join(' / ')}<//
    >`
  );
};

/**
 * Latest resource readings and admission status.
 *
 * @param {{job:any}} props - The job
 * @returns {Markup} Resource entries
 */
const JobResources = ({ job }) => html`
  ${cpuRows(job).map(([term, text]) => html`<${Entry} term=${term}>${text}<//>`)}
  ${job.resources?.pausedForMemory ? html`<${Entry} term="State">Paused for memory<//>` : null}
  ${job.resources?.heldByMemoryLimit ? html`<${Entry} term="State">Held by its own memory limit<//>` : null}
  ${job.failureKind === 'memory' ? html`<${Entry} term="Failure">Memory<//>` : null}
  ${job.resources?.waitingForMemory ? html`<${Entry} term="Queue">waiting for memory<//>` : null}
  ${
    job.resources
      ? html`<${Used}
            term="Memory"
            of=${[job.resources.memoryBytes, job.resources.memoryMax]}
            text=${bytes}
          />
          <${Used}
            term="Peak memory"
            of=${[job.resources.memoryPeak]}
            text=${bytes}
          />
          <${Used}
            term="Memory estimate"
            of=${[job.resources.memoryEstimate]}
            text=${bytes}
          />
          <${Used}
            term="Tasks"
            of=${[job.resources.tasks, job.resources.tasksMax]}
            text=${String}
          />
          ${job.resources.limitState && job.resources.limitState !== 'unknown' && html`<${Entry} term="Memory and tasks">${job.resources.limitState}<//>`}
          ${job.resources.detached ? html`<${Entry} term="Limits">Process tree sample, limits unverified<//>` : null}`
      : null
  }
`;

/**
 * @param {{pull?:{number:number,state:string}}} props - Host snapshot
 * @returns {Markup} PR number and last reported state
 */
const Delivery = ({ pull }) =>
  pull && Number.isSafeInteger(pull.number)
    ? html`<${Entry} term="Delivery"
        >PR #${pull.number} ${String(pull.state)}<//
      >`
    : null;

/**
 * @param {string} commit - Full commit id
 * @returns {Markup} An abbreviated commit ID with the full hash in a tooltip
 */
const shortCommit = commit =>
  html`<${Tooltip} content=${commit}
    ><code tabindex="0">${commit.slice(0, 7)}</code><//
  >`;

/**
 * What a branch was checked on, when its target had moved by the time the job
 * finished.
 *
 * @param {{ metadata?: Record<string, any> }} props - The job's metadata
 * @returns {Markup} The note, or nothing when the branch has the target
 */
export const TargetNote = ({ metadata = {} }) => {
  const { baseCommit, targetCommit, targetConflicts } = metadata;
  if (typeof baseCommit !== 'string' || typeof targetCommit !== 'string') {
    return null;
  }

  return html`<p>
      Checked on ${shortCommit(baseCommit)}. The target has moved to
      ${' '}${shortCommit(targetCommit)} since.
    </p>
    ${Array.isArray(targetConflicts) && targetConflicts.length > 0 ? html`<p class="error">Conflicts with the target in ${targetConflicts.join(', ')}.</p>` : null}`;
};

/**
 * The last commit of a job. For a job another node ran, its link is the way
 * to the changes, once the commit is on the Git host.
 *
 * @param {{ job: any, commitRoot?: string | null }} props - The job, and the
 * start of a commit's address on its project's host
 * @returns {Markup} The entry, or nothing without commits
 */
const LastCommit = ({ job, commitRoot }) => {
  if (!madeCommits(job)) {
    return null;
  }

  const { commit, commits, pushed } = job.metadata;

  return html`<${Entry} term=${commits > 1 ? 'Last commit' : 'Commit'}>
    <span class="value-line">
      <span class="nowrap"><${ReviewCommit} sha=${commit} /></span>
      ${pushed && commitRoot ? html`<a href=${commitRoot + commit}>View commit</a>` : null}
    </span>
  <//>`;
};

/**
 * Resources, branch, last commit, worktree and node of a job.
 *
 * @param {{ job: any, nodeName: string | null, commitRoot?: string | null }}
 * props - The job, the name of its node, and the start of a commit's address
 * @returns {Markup} The key-value pairs
 */
const WhereItRuns = ({ job, nodeName, commitRoot }) => {
  const base =
    job.baseRef &&
    html`<span class="job-line"
      >from <${LongValue} value=${job.baseRef} label="base reference"
    /></span>`;
  return html`<${JobResources} job=${job} />
    ${typeof job.metadata?.fallback?.reason === 'string' ? html`<${Entry} term="Fallback">${job.metadata.fallback.reason}<//>` : null}
    <${Entry} term="Mode"
      >${job.mode === 'ro' ? 'Read-only' : 'Read and write'}<//
    >
    <${Delivery} pull=${job.metadata?.pullRequest} />
    <${Entry} term="Branch">
      ${
        job.branch
          ? html`<span class="value-line">
                <${LongValue} value=${job.branch} label="branch" />
                ${base}
              </span>
              ${job.pushSkipped ? html`<p>Not pushed: this project keeps branches local. <a href=${href(`/projects?edit=${encodeURIComponent(job.projectId)}`)}>Turn on pushing in the project's settings</a></p>` : null}
              <${TargetNote} metadata=${job.metadata} />`
          : base || DASH
      }
    <//>
    <${LastCommit} job=${job} commitRoot=${commitRoot} />
    ${
      job.metadata?.worktree
        ? html`<${Entry} term="Worktree">
            <${LongValue}
              value=${job.metadata.worktree}
              label="worktree path"
            />
          <//>`
        : null
    }
    <${Entry} term="Node">
      <${NodeName}
        id=${job.leaseNode ?? job.nodeAffinity ?? null}
        name=${nodeName}
        pid=${job.pid}
      />
    <//>`;
};

/**
 * What a job is and where it runs, with the names of its project, node and
 * accounts as given.
 *
 * @param
 * {{ job: any, reload?:()=>void, project?: Project, nodeName?: string | null, accounts?: any[] }}
 * props - The job, the names of its project and node, and the accounts, when
 * known
 * @returns {Markup} The card
 */
export const JobDetailsCard = ({
  job,
  reload,
  project,
  nodeName = null,
  accounts,
}) =>
  html`<${Card} title="Details">
    <${KeyValues}>
      <${Entry} term="Project"
        ><${ProjectLink} project=${project} fallback=${job.projectId}
      /><//>
      <${Entry} term="Kind">
        ${sentenceCase(job.kind)}${job.parentId ? html` of <a href=${href(jobPath(job.parentId))}>${job.parentId}</a><${RelatedRunAgain} key=${job.parentId} id=${job.parentId} />` : null}
      <//>
      ${
        job.metadata?.rerunOf
          ? html`<${Entry} term="Rerun of"
              ><a href=${href(jobPath(job.metadata.rerunOf))}
                ><code>${job.metadata.rerunOf}</code></a
              ><${RelatedRunAgain}
                key=${job.metadata.rerunOf}
                id=${job.metadata.rerunOf}
            /><//>`
          : null
      }
      ${job.waitsForLanding && html`<${Entry} term="Waits for">${job.waitsForLanding}<//>`}
      <${JobAccount} job=${job} accounts=${accounts} reload=${reload} />
      <${Entry} term="Model"
        ><${JobModelButton} key=${job.id} job=${job} reload=${reload}
      /><//>
      ${job.metadata?.model && job.metadata.model !== job.model ? html`<${Entry} term="Reported model">${job.metadata.model}<//>` : null}
      <${WhereItRuns}
        job=${job}
        nodeName=${nodeName}
        commitRoot=${project?.commitRoot}
      />
      <${Entry} term="Priority">
        ${job.priority}${job.position ? ` · #${job.position} in queue` : ''}
      <//>
      <${JobCheckRuns} job=${job} />
      <${Entry} term="Attempts">${job.attempts} of ${job.maxAttempts}<//>
      ${job.labels?.length ? html`<${Entry} term="Labels">${job.labels.join(', ')}<//>` : null}
    <//>
  <//>`;

/**
 * What a job is and where it runs, loading the names of its project, node and
 * accounts.
 *
 * @param {{ job: any, reload?:()=>void }} props - The job
 * @returns {Markup} The card
 */
export const JobDetails = ({ job, reload }) => {
  const project = useItem(job.projectId, loadProject);
  const nodeName = useItem(
    job.leaseNode ?? job.nodeAffinity ?? null,
    loadNode
  )?.name;
  const usedId = job.metadata?.usedAccountId ?? null;
  const pinned = useItem(job.accountId ?? null, loadAccount);
  const remote = job.leaseNode && job.leaseNode !== status.value?.node?.id;
  const used = useItem(
    remote || usedId === job.accountId ? null : usedId,
    loadAccount
  );

  return html`<${JobDetailsCard}
    job=${job}
    reload=${reload}
    project=${project}
    nodeName=${nodeName}
    accounts=${[pinned, used].filter(Boolean)}
  />`;
};

/** How a finished job's last entry reads, by its state. */
const ENDINGS = /** @type {Record<string, [TimelineKind, string]>} */ ({
  succeeded: ['finished', 'Finished'],
  failed: ['failed', 'Failed'],
  cancelled: ['cancelled', 'Cancelled'],
  parked: ['parked', 'Parked'],
});

/**
 * How a job ended. A parked one had ended before somebody cancelled it.
 *
 * @param {any} job - The job
 * @param {number | null} ran - How long it ran
 * @param {string | null} exit - Its exit code, in words
 * @returns {TimelineEntry[]} The entries
 */
const endEntries = (job, ran, exit) => {
  if (!job.finishedAt) {
    return [];
  }

  const cancelled = job.metadata?.cancelled;
  const state = cancelled ? 'parked' : job.state;
  const [kind, label] = ENDINGS[state] ?? ['other', 'Finished'];
  /** @type {TimelineEntry} */
  const ended = {
    key: 'finished',
    at: job.finishedAt,
    kind,
    label,
    note: [ran === null ? null : `Ran for ${duration(ran)}`, exit]
      .filter(Boolean)
      .join(' · '),
  };
  if (!cancelled) {
    return [ended];
  }
  /** @type {TimelineEntry} */
  const stopped = {
    key: 'cancelled',
    at: cancelled.at,
    kind: 'cancelled',
    label: 'Cancelled',
    note: cancelled.reason,
  };

  // One that was only on hold has no earlier end.
  return cancelled.at > job.finishedAt ? [ended, stopped] : [stopped];
};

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
      text: `By ${actorText(job.createdBy)}`,
      content: html`By
        <${UserLink}
          actor=${job.createdBy}
          personId=${job.requesterPersonId}
        />`,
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

  entries.push(...endEntries(job, ran, exit));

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
export const JobTimeline = ({ job }) => {
  const relations = [...(job.relations ?? []), ...(job.relatedJobs ?? [])];
  const { items, paging } = useWindowedList(relations, job.id);
  return html`<${Card} title="Timeline" class="job-timeline">
    <div
      class="job-timeline-body"
      role="region"
      aria-label="Timeline entries"
      tabindex="0"
    >
      ${
        relations.length
          ? html`<${RelationEvents} job=${job} events=${items} />
              ${paging ? html`<${PagingFooter} paging=${paging} automatic=${false} moreLabel="Show more" endLabel="All entries shown" />` : null}
              <hr />`
          : null
      }
      <${Timeline}
        label="What happened to the job"
        entries=${jobTimeline(job)}
      />
      ${
        job.resultSummary
          ? html`<${JobReport}
              key=${job.id}
              jobId=${job.id}
              summary=${job.resultSummary}
            />`
          : null
      }
    </div>
  <//> `;
};
