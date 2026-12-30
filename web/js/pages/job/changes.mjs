import {
  ChangedFiles,
  ChangesSkeleton,
} from '../../components/changes-dialog.mjs';
import { Notice } from '../../components/notice.mjs';
import { ReviewCommit } from '../../components/review-rounds.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { num } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** A full hash. The node that ran a job reports its commits unchecked. */
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Whether a job finished with commits of its own. The merge queue's jobs hold
 * the commits of others.
 *
 * @param {any} job - The job
 * @returns {boolean} True when it did
 */
export const madeCommits = job =>
  job.state === 'succeeded' &&
  job.createdBy !== 'merge-queue' &&
  job.metadata?.commits > 0 &&
  SHA.test(job.metadata.commit);

/**
 * Whether a job's page has the Changes tab. Only the node that ran a job is
 * sure to have its commits. Until the status says which node this is, the tab
 * shows: on a single machine that is right, and it does not pop up later. Jobs
 * of early versions recorded no commit to compare with.
 *
 * @param {any} job - The job
 * @returns {boolean} True when it has
 */
export const showsChanges = job =>
  madeCommits(job) &&
  SHA.test(job.metadata.baseCommit) &&
  job.leaseNode === (status.value?.node.id ?? job.leaseNode);

/**
 * Reads the diff of one file of a job.
 *
 * @param {string} id - The job's id
 * @param {string} path - The file
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any>} The diff
 */
const loadDiff = (id, path, signal) =>
  api.get(
    `/jobs/${encodeURIComponent(id)}/diff?path=${encodeURIComponent(path)}`,
    { signal }
  );

/**
 * The commits of a job, newest first.
 *
 * @param {{ commits: { sha: string, subject: string, author: string, at: number }[] }}
 * props - The commits
 * @returns {Markup} The card
 */
const Commits = ({ commits }) =>
  html`<${Card} title="Commits">
    <ul class="commit-list" aria-label="Commits">
      ${commits.map(
        commit =>
          html`<li key=${commit.sha} class="row">
            <span class="commit-subject">${commit.subject}</span>
            <span class="row muted small">
              <span>${commit.author} · <${Time} at=${commit.at} /></span>
              <span class="nowrap"><${ReviewCommit} sha=${commit.sha} /></span>
            </span>
          </li>`
      )}
    </ul>
  <//>`;

/**
 * What a job changed: its commits, then its files with the diff of the one
 * selected.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The tab's content
 */
export const JobChanges = ({ job }) => {
  const changes = useResource(
    signal =>
      api.get(`/jobs/${encodeURIComponent(job.id)}/changes`, { signal }),
    [job.id]
  );

  if (changes.loading) {
    return html`<div class="stack">
      <${SkeletonCard} shape="list" rows=${1} label="Loading the commits…" />
      <${ChangesSkeleton} />
    </div>`;
  }

  // The tab is only there for recorded commits, so it is the project that is
  // missing. Its jobs stay in the history.
  if (changes.error instanceof ApiError && changes.error.status === 404) {
    return html`<${Notice}
      ><p>
        This job's project was removed, so its changes can no longer be shown.
      </p><//
    >`;
  }

  if (!changes.data) {
    return html`<${ErrorNotice}
      error=${changes.error}
      retry=${changes.reload}
      title="Could not load the changes"
    />`;
  }

  const { note, commits, commitsTruncated, files, filesTruncated } =
    changes.data;
  const notes = [
    note,
    commitsTruncated &&
      `Only the ${num(commits.length)} newest commits are listed.`,
    filesTruncated && `Only the first ${num(files.length)} files are listed.`,
  ].filter(Boolean);

  return html`<div class="stack">
    ${notes.length > 0 ? html`<${Notice}>${notes.map(text => html`<p>${text}</p>`)}<//>` : null}
    ${commits.length > 0 ? html`<${Commits} commits=${commits} />` : null}
    ${
      files.length > 0
        ? html`<${ChangedFiles}
            id=${job.id}
            label="Files of this job"
            files=${files}
            load=${loadDiff}
          />`
        : html`<${Card}><${Empty} title="No files changed" /><//>`
    }
  </div>`;
};

/** @param {any} job - Job with its related jobs
 * @returns {{id:string,label:string}[]} The sections its page has */
export const sectionsOf = job => [
  { id: 'overview', label: 'Overview' },
  ...(showsChanges(job) ? [{ id: 'changes', label: 'Changes' }] : []),
  {
    id: 'related',
    label: `Sub-jobs & follow-ups (${job.relatedJobs?.length ?? 0})`,
  },
];
