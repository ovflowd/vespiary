import { samplesQuery } from '#api/query-schemas.mjs';
import { jobDiffQuery } from '#api/routes/job-changes.mjs';
import { recoverySchema } from '#api/routes/job-push.mjs';
import { dismissReviewLoops, reviewControl } from '#api/routes/job-review.mjs';
import { stackBody } from '#api/routes/job-stack.mjs';
import { listQuery, tailQuery } from '#api/routes/jobs.mjs';
import { mergeQueueQuery } from '#api/routes/merge-queue.mjs';
import { tasksQuery } from '#api/routes/tasks.mjs';
import { idParams } from '#api/validation.mjs';
import { controls } from '#git/queue/control.mjs';
import { removeSchema } from '#services/jobs.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ, READ_OR_OWN_JOB } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const OWN_JOB = "A job's own `agent` token may read it too.";

const JOB_FILE_IDS = {
  output: 'getJobOutput',
  log: 'getJobLog',
  setup: 'getJobSetupLog',
};

/**
 * The output and the logs share their shape.
 *
 * @param {'output' | 'log' | 'setup'} file - Which file
 * @param {string} summary - What it reads
 * @param {string} [what] - What the file holds, before the shared text
 * @returns {Operation} The operation
 */
const jobFile = (file, summary, what = '') => ({
  method: 'GET',
  path: `${V1}/jobs/:id/${file}`,
  id: JOB_FILE_IDS[file],
  tag: 'Jobs',
  summary,
  description: `${what}The last \`tail\` lines (default 200), kept on the node that ran the job. With \`paged=1\`, returns JSON with text and a byte cursor \`next\` (zero at the start). Pass that cursor as \`before\` for older text. With \`follow=1\`, a server-sent event stream instead: \`chunk\` events with new lines, then one \`end\` event with the job's final state. ${OWN_JOB}`,
  roles: READ_OR_OWN_JOB,
  projects: 'scoped',
  params: idParams,
  query: tailQuery,
  produces: ['text', 'sse', 'json'],
});

/** @type {Operation[]} */
export const JOB_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/jobs/:id/stack`,
    id: 'setJobStack',
    tag: 'Jobs',
    summary: 'Detach or reattach a job and its descendants in the stack view',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: idParams,
    body: stackBody,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/review-loop`,
    id: 'controlReviewLoop',
    body: reviewControl,
    tag: 'Jobs',
    summary: 'Pause, resume, cancel or dismiss a review loop',
    description:
      'Pause holds new rounds and queued children. Cancel also cancels the active review or fix. Dismiss ends a loop waiting for a decision, or a pending loop held by the global review pause, and cancels its queued and parked children.',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/review/loops/dismiss`,
    id: 'dismissReviewLoops',
    body: dismissReviewLoops,
    tag: 'Jobs',
    summary: 'Dismiss selected waiting review loops',
    description:
      'Pass the original job IDs from the review metrics list. The response has dismissed and skipped ID arrays. Missing jobs, loops that are no longer waiting and jobs of projects the caller may not steer are skipped.',
    roles: ADMIN,
    person: 'may `steer` in the project of each loop',
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/stop-autopilot`,
    id: 'stopReviewAutopilot',
    body: 'none',
    tag: 'Jobs',
    summary: 'Stop review autopilot for a job',
    description:
      'Stop future automatic rounds for this work or one of its reviews or fixes. Existing jobs keep their queue state.',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/recover-push`,
    id: 'recoverJobPush',
    body: recoverySchema,
    tag: 'Jobs',
    summary: 'Authorize a legacy push to a named Git repository',
    description:
      'Only for jobs without a recorded identity. Verify the destination independently. It must match the project and clone URLs. Normal branch and node safeguards apply. The request and outcome are audited.',
    roles: ADMIN,
    sessionOnly: true,
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/merge-queue`,
    id: 'listMergeQueue',
    tag: 'Jobs',
    summary: 'List merge queues and standing approvals',
    query: mergeQueueQuery,
    description:
      'One queue per configured project and base branch, of the projects the caller steers, operates or manages. When present, front.id identifies the first job and front.text describes its progress or wait, including observed time queued and the repository workflow backlog when available. landingLock gives the owner, started, heartbeat and until times. Entries include status, queuedBehind and unchanged, which is true if a retry can only repeat the last failure. In grant-based queues, grantReview is waiting for reviews eligible for inclusion and covered for reviews already within the active grant window or its confirmed snapshot. Coverage still requires the separate landing checks. allowBaselineFailures and pauseOnRedBase describe the saved local-check policy. branchWarning explains a mismatch with the branch the job was built for. A direct candidate preserves the reviewed SHA. stackedOn names the preceding entry during preparation. overlap counts the files of an entry whose change the target already holds. people names everyone who wrote or queued the work or what it continues. landingDenied says why the caller cannot approve the landing of an entry that waits for it. For such an entry, counted lists who approved it (name, at, standing), needed says how many approvals it takes (left out while one is needed and none given), turnedDown names whose rejection holds it and short says why the number cannot be reached. work is the fix, repair, integration or check job behind an entry, with its job ID, state and a text for people, since when it runs, and a note if something happened to it. tries gives the used tries and their limit. needsPerson is true if another try or a fix job cannot end a failure, so the queue starts none. failedAt and leftAt say when an entry failed or left the queue. Entries that left stay for mergeQueue.historyDays. Use an owner passkey session with grantProject and grantBase to preview waiting review eligibility and GitHub checks for one target.',
    roles: ADMIN,
    person: 'may `steer`, `operate` or `manage` in a project',
  },
  {
    method: 'POST',
    path: `${V1}/merge-queue`,
    id: 'changeMergeQueue',
    tag: 'Jobs',
    summary: 'Manage reviewed work and landing grants',
    description:
      'Use the project ID for automatic, manual, pause, resume, grant, revoke, retry-failed and remove-failed. The last two change eligible failed entries in one request. Send previewFailed true to list eligible entries without changing the queue, then send their IDs as failedIds to apply only if the eligible set still matches. Automatic and manual set `mergeQueue.queueReviewedWork` in the overrides of the project. Other actions take the reviewed job ID. After a branch warning, repeat add with base and confirmBase true to queue the work for a different branch. In the project, `steer` covers add, up, down, priority and remove, `operate` those, pause, resume, retry, retry-failed, remove-failed, revoke and inspect, and `manage` every action. Only a fresh passkey session can grant, reconcile or withdraw-rejection: grant an owner’s, the other two one of who has `manage` there. approve takes such a session of who has `land` there, or their own token with `approve` in its list, for work they did not ask for. To grant, send scope from the queue, or waitingScope as scope with includeWaiting true. Optionally send reviewKeys from the grant preview to authorize only those eligible waiting reviews. Automatic enrollment alone does not grant landing. withdraw-rejection lets a job be approved that somebody turned down and needs that job to wait for a decision. An approval counts towards the landing.minApprovals setting. Inspecting a candidate SHA gets the remote tip, eligible outcome and explanation without changing the queue. Reconcile checks the candidate SHA and outcome again. Use landed for an exact match, not-landed for an absent candidate or landed-descendant only for unknown: verify when the tip has advanced beyond both the candidate and the recorded base. Approval requires the exact candidate and expected base commit IDs.',
    roles: ADMIN,
    person: 'may `steer`, `operate` or `manage` in the project',
    body: controls,
  },

  {
    method: 'GET',
    path: `${V1}/jobs`,
    id: 'listJobs',
    tag: 'Jobs',
    summary: 'List jobs in every state',
    description: `Newest first. Jobs queued by a person include \`requesterPersonId\` when available. Pass \`offset\` to skip matching jobs. \`before=<id>\` gives the jobs older than that one, \`after=<id>\` the newer ones. \`total\` is how many jobs match the filters and \`offset\` how many of those are newer than the page, so a page shows jobs \`offset + 1\` to \`offset + jobs.length\`. \`q\` keeps the jobs whose title, prompt, id or branch contains the text, ignoring case, and combines with the other filters and the cursors.

\`view=summary\` leaves out what a list does not show: \`prompt\`, \`resultSummary\`, \`error\`, \`relatedJobs\`, \`followUps\`, the rounds of the review loop and most of \`metadata\`; \`GET /jobs/{id}\` has them. \`ids\` keeps the jobs named (comma-separated, at most 200). The answer has an \`ETag\`: send it as \`If-None-Match\` for a 304 when nothing changed.

Counting costs one extra query per call, and a second one for a page asked for with \`before\` or \`after\`. With \`q\` each of these reads every job the other filters leave, prompts included, so a search is slower on a long history.`,
    roles: READ,
    projects: 'scoped',
    query: listQuery,
  },
  {
    method: 'GET',
    path: `${V1}/tasks`,
    id: 'listTasks',
    tag: 'Jobs',
    summary: 'List the issues jobs work on',
    description: `One task per issue and project, latest activity first. \`taskId\` names the written task for that issue in the same project, or is null when there is none. \`state\` is \`in-progress\` while a linked job, its review or its merge queue entry is under way, \`needs-attention\` when the newest work failed, was cancelled or parked, or its review or its landing stopped, or when any of the work waits for a decision or to be resumed, and else \`finished\`. For finished work \`landed\` says whether the merge queue landed it; it is null when the project has no merge queue, the job was read-only, or a later job landed and was deleted, so that nobody can tell whether this work landed with it. \`jobs\` has up to 5 as \`{ id, title, state, reviewStatus, landing }\`, first the one the state comes from, then the newest, and \`jobCount\` counts them all; a review, an automatic fix or a merge queue job counts as the job it serves. Pull requests are left out. An issue found only in commit text joins a task but does not make one.

\`landing\` is where the merge queue has a job: \`moving\`, \`paused\` with its queue, \`undecided\` until somebody approves the landing, \`unverified\` when the queue could not tell whether it landed, \`failed\`, \`landed\`, or null when no queue has it or the job or its review goes on.

\`counts\` has the tasks in each state under the other filters, and \`total\` those that match all of them. \`q\` looks in the issue's number and address and in the titles of its jobs, not in its own title. \`truncated\` is true when more than 1,000 jobs have links: older jobs are then not included.

\`title\` and \`issueState\` (\`open\` or \`closed\`) are read from the Git host for each page, for at most two seconds, and are null when it gave no answer or an error. An issue it no longer shows to the project's account is left out of \`tasks\`, though still counted. An \`orchestrator\` token always gets null. With \`titles=0\` the host is not asked: both are null, and issues it would not show are in \`tasks\` too.`,
    roles: READ,
    projects: 'scoped',
    query: tasksQuery,
  },
  {
    method: 'GET',
    path: `${V1}/jobs/:id`,
    id: 'getJob',
    tag: 'Jobs',
    summary: 'Read a job',
    description: `\`resources\` gives memory usage and limits in bytes, task counts and limits, CPU readback and whether a queued job is waiting for memory. \`resources.cpu\` compares the node-capped cores and requested affinity with \`actualCores\` and \`actualAffinity\` at launch. Null means unverified unless \`unlimited\` confirms no quota. With \`inherited\`, the CPU list comes from the parent. Older workers omit readback. \`heldByMemoryLimit\` is true while a running job is slowed by its own soft memory limit rather than by a full node. \`pushSkipped\` is \`project-disabled\` when the project kept new commits local, otherwise null. \`pushError\` says why the executor could not commit or push the job's branch, such as a push the remote rejected, or is \`null\`. Such a job can still be \`succeeded\`; its work then stays only on the node that ran it, and the text names that node, the cause and the next step. \`waits\` lists the approvals a job waits for before it may run, each with its \`kind\`, \`ref\`, \`state\` and \`since\`. For admins, \`accountHold\` says why a queued job waits for an account, and \`accountHoldUntil\` when that ends if it is known, such as the reset of a usage limit. For readers other than job-scoped agents, a stored 500-character \`resultSummary\` can include one extra character when the report continues. Read the full Markdown with \`GET /jobs/{id}/result\`. ${OWN_JOB}`,
    roles: READ_OR_OWN_JOB,
    projects: 'scoped',
    params: idParams,
  },
  jobFile('output', "Read a job's output"),
  jobFile(
    'log',
    "Read a job's stderr log",
    "The agent's stderr. Jobs that ran before the setup log existed have the setup command's output here too. "
  ),
  jobFile(
    'setup',
    "Read a job's setup log",
    "The project's setup command's output, run before the agent: the command, what it printed and how it ended (`[vespiary] setup exited with code 0 after 12.3 s`). Empty when the attempt ran no setup. "
  ),
  {
    method: 'GET',
    path: `${V1}/jobs/:id/result`,
    id: 'getJobResult',
    tag: 'Jobs',
    summary: "Read a job's result report",
    description: `The agent's \`result.md\`, with a notice when the project kept the branch local. Any node serves a succeeded job's result, up to 64 KB. ${OWN_JOB}`,
    roles: READ_OR_OWN_JOB,
    projects: 'scoped',
    params: idParams,
    produces: 'markdown',
  },
  {
    method: 'GET',
    path: `${V1}/jobs/:id/changes`,
    id: 'getJobChanges',
    tag: 'Jobs',
    summary: 'List the commits and files a job changed',
    description:
      'Returns `{ base, head, note, commits, commitsTruncated, files, filesTruncated }`. `commits` has the 100 newest as `{ sha, subject, author, at }`, without merges. `files` has the first 1,000 as `{ path, status, oldPath?, additions, deletions, binary }`, where `status` is `add`, `modify`, `delete` or `rename`. An automatic fix shows its own round. Once it merged a newer target it is compared with that instead, so earlier rounds can show too; `note` says so. When the agent itself merged or rebased onto a newer target during its run, the changes that came with it are listed as well; `note` says so when there is a merge commit. Stored values of 8 characters or more and known token formats are replaced by asterisks. A 404 for a job without recorded commits, and for merge queue and review jobs. A 409 when this node cannot read the commits, naming the node that ran the job, and for a SHA-256 repository.',
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/jobs/:id/diff`,
    id: 'getJobDiff',
    tag: 'Jobs',
    summary: 'Read the diff of one file a job changed',
    description:
      '`path` must be one that `GET /jobs/:id/changes` compares, as it shows it; any other is a 404. Returns `{ path, status, oldPath?, binary, truncated, patch }`: `patch` is the unified diff, empty for a binary file, cut at 512 KiB with `truncated`, and empty with `truncated` for a file too large to compare. Stored values of 8 characters or more and known token formats are replaced by as many asterisks. A 409 when this node cannot read the commits.',
    roles: READ,
    projects: 'scoped',
    params: idParams,
    query: jobDiffQuery,
  },
  {
    method: 'GET',
    path: `${V1}/jobs/:id/usage`,
    id: 'getJobUsage',
    tag: 'Jobs',
    summary: "Report a job's token usage",
    description: `In total and per model, including the latest running attempt. Add \`inputTokens\`, \`outputTokens\` and \`reasoningTokens\` for the total. Cache reads and writes are separate. \`reportedRecords\` counts rows contributing to \`costUsd\`. For \`subscriptionRecords\`, \`estimatedCostUsd\` gives the approximate API equivalent when all model prices are known. ${OWN_JOB}`,
    roles: READ_OR_OWN_JOB,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/jobs/:id/samples`,
    id: 'getJobSamples',
    tag: 'Jobs',
    summary: "Read a job's CPU and memory samples",
    description: OWN_JOB,
    roles: READ_OR_OWN_JOB,
    projects: 'scoped',
    params: idParams,
    query: samplesQuery,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/push`,
    id: 'pushJob',
    body: 'none',
    tag: 'Jobs',
    summary: "Push a finished job's branch",
    description:
      'Create the generated branch of a successful read-write job from its saved commit on the original node and repository. Requires a recorded repository identity. Existing and default branches are protected. Repeated requests return the successful job. Does not enable automatic pushes.',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: idParams,
  },
  {
    method: 'DELETE',
    path: `${V1}/jobs/:id`,
    id: 'deleteJob',
    tag: 'Jobs',
    summary: 'Delete a finished job from the history',
    description:
      'A succeeded, failed or cancelled job. See `POST /jobs/delete`.',
    roles: ADMIN,
    person: 'may `manage` in the project',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/delete`,
    id: 'deleteJobs',
    tag: 'Jobs',
    summary: 'Delete finished jobs from the history',
    description: `\`{ "ids": [...] }\` (at most 1000) deletes the jobs named; \`{ "all": true, "project", "state" }\` deletes every one that matches, where \`all\` must be there so an empty body cannot delete the whole history, and \`state\` is one or more of \`succeeded\`, \`failed\` and \`cancelled\` (all three by default). Queued, running and parked jobs are never deleted. The answer is \`{ "deleted", "ids" }\`, with at most 1000 of the deleted ids. Otherwise none is deleted.

The optional project must be an ID. The optional q uses the same text search as the job list. Send preview=true for count, expected and items (the titles and states of up to 100 matching jobs), then include expected without preview to reject changes to the matching jobs (409).

A deleted job's stored result and samples go with it; its token usage stays in the usage totals, and its events and audit entries age out as usual. The janitor of the node that ran it removes the job's folder and its idle, clean worktree on its next full pass; a satellite, whose store does not know the job, only drops its logs after the retention. A review's \`parentId\` or a rerun's \`metadata.rerunOf\` that named a deleted job then names a job that is not found.`,
    roles: ADMIN,
    person: 'may `manage` in the project of every job matched',
    body: removeSchema,
  },
];
