import { modelId } from '#config/fields.mjs';
import { actorName } from '#core/actors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson, num } from '#store/columns.mjs';

import { withoutPlan } from './check-plan.mjs';
import { FAILURE_KINDS } from './constants.mjs';
import { ownBranch } from './job-branch.mjs';
import { seriesMetrics } from './review/metrics.mjs';
import { findingsVerdict, structuredVerdict } from './review/reports.mjs';
import { parseVerdict } from './review/verdict.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Round } from './review/prompts.mjs' */
/** @import { FindingDecision } from '#src/review/convergence.mjs' */
/** @import { Job, JobResult, JobState, LeasedJob } from './types.d.ts' */

/**
 * Whether a finished job made commits that only its node has: something to
 * push, and a reason for what continues the job to stay there.
 *
 * @param {Record<string,unknown>} metadata - Of the job
 * @returns {boolean} True for unpushed commits
 */
export const hasUnpushedCommit = ({ commit, commits, pushed }) =>
  pushed === false &&
  Number.isSafeInteger(commits) &&
  Number(commits) >= 1 &&
  typeof commit === 'string' &&
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit);

/**
 * Older executors recorded only the commit, push flag and Git error. File
 * snapshots also stay local, but have their own write approval instead.
 *
 * @param {Record<string,unknown>} metadata - Untrusted executor result
 * @returns {Pick<Job,'metadata'|'pushError'|'pushSkipped'>} Branch outcome
 */
export const branchOutcome = metadata => {
  const error = metadata.gitError;
  const pushError =
    typeof error === 'string' && error.trim()
      ? scrubText(error.trim(), Infinity)
      : null;
  const local =
    metadata.pushed === false &&
    !pushError &&
    typeof metadata.commit === 'string' &&
    typeof metadata.commits === 'number' &&
    metadata.commits > 0 &&
    !('sourceWrite' in metadata) &&
    !metadata.sourceWriteError;
  const skipped =
    metadata.pushSkipped === 'project-disabled' ||
    metadata.pushSkipped === undefined;
  return {
    metadata:
      typeof error === 'string'
        ? { ...metadata, gitError: scrubText(error, Infinity) }
        : metadata,
    pushError,
    pushSkipped: local && skipped ? 'project-disabled' : null,
  };
};

/**
 * Whether a job's own commits are drafts, as noted when it was leased: Vespiary
 * writes and signs the final ones. A note of another node's lease does not
 * count.
 *
 * @param {Pick<Job,'leaseNode'|'metadata'>} job - Leased job
 * @returns {boolean} False when the job signs its commits itself
 */
export const leavesDrafts = ({ leaseNode, metadata }) =>
  leaseNode !== null && metadata.finalCommits?.node === leaseNode;

/**
 * Include memory outcomes when an executor supplied evidence.
 * @param {Row} row - Job data
 * @returns {{ memoryPeak?: number }} The peak, or nothing
 */
const memoryOutcome = row =>
  typeof row.memory_peak === 'string' || typeof row.memory_peak === 'number'
    ? { memoryPeak: Number(row.memory_peak) }
    : {};

/**
 * What ended the last attempt, if its node knew.
 * @param {Row} row - Job data
 * @returns {Pick<Job,'failureKind'>} Its kind, or nothing
 */
export const failureKind = ({ failure_kind: stored }) => {
  const kind = FAILURE_KINDS.find(known => known === stored);
  return kind ? { failureKind: kind } : {};
};

/** Older nodes keep the last base retry on the active row.
 * @param {Row} row - Current job
 * @returns {string|null} Current diagnosis
 */
export const visibleError = row => {
  if (
    ['queued', 'leased', 'running'].includes(row.state) &&
    row.error?.startsWith('blocked: stale base')
  ) {
    return null;
  }
  return row.error
    ? scrubText(jobError(row.error), Infinity)
    : (row.error ?? null);
};

/**
 * Older cancellations kept the recorded actor, which masking would hide.
 * @param {string} error - Stored error
 * @returns {string} The message with a readable actor
 */
const jobError = error =>
  error.replace(
    /^((?:cancelled|queue cleared) by )(token:\S.*)$/s,
    (_, action, actor) => action + actorName(actor)
  );

/**
 * The metadata of a job. An older node leaves the note about an earlier cancel
 * on a job that it queues again, and development builds of 0.3.0 left what they
 * found out about check rules.
 * @param {Row} row - Job data
 * @returns {Record<string,any>} Its metadata, with that note only on the job it is about
 */
const jobMetadata = row => {
  const {
    cancelled,
    checkShadow: _checkShadow,
    proofResult: _proofResult,
    shadowBase: _shadowBase,
    ruleProof,
    ...metadata
  } = fromJson(row.metadata, {}) ?? {};
  if (ruleProof) {
    metadata.ruleProof = true;
  }
  return cancelled &&
    row.state === 'cancelled' &&
    cancelled.at >= Number(row.finished_at)
    ? { ...metadata, cancelled }
    : metadata;
};

/**
 * Maps the persisted review series onto the job.
 * @param {Row} row - Job data
 * @returns {{ autopilot?: Record<string, any> }} The review series, or nothing
 */
const reviewOutcome = row => {
  if (!row.review_root && !row.review_status) {
    return {};
  }

  const data = fromJson(row.review_data, {});

  return {
    autopilot: {
      root: row.review_root ?? row.id,
      status: row.review_status,
      ...data,
      ...(typeof row.root_title === 'string' && { rootTitle: row.root_title }),
      ...(row.review_data && seriesMetrics(data)),
      reviewCutoffAt: num(row.review_cutoff_at),
    },
  };
};

/**
 * Maps a `jobs` row. The lease token is a fencing capability: it is left out
 * here and only handed to the leasing node.
 *
 * @param {Row} row - The row
 * @returns {Job} The job
 */
export const toJob = row => ({
  id: row.id,
  links: fromJson(row.issue_links, { issues: [] }),
  projectId: row.project_id,
  title: row.title,
  prompt: row.prompt,
  kind: row.kind,
  parentId: row.parent_id ?? null,
  provider: row.provider,
  model: row.model ?? null,
  effort: row.effort ?? null,
  accountId: row.account_id ?? null,
  mode: row.mode,
  baseRef: row.base_ref ?? null,
  branch: row.branch ?? null,
  labels: fromJson(row.labels, []),
  nodeAffinity: row.node_affinity ?? null,
  priority: Number(row.priority),
  rank: Number(row.rank),
  state: row.state,
  attempts: Number(row.attempts),
  maxAttempts: Number(row.max_attempts),
  createdBy: row.created_by,
  ...(row.requester_id && { requesterPersonId: row.requester_id }),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  startedAt: num(row.started_at),
  finishedAt: num(row.finished_at),
  availableAt: row.followup_wait_for ? null : num(row.available_at),
  leaseNode: row.lease_node ?? null,
  leaseExpiresAt: num(row.lease_expires_at),
  exitCode: num(row.exit_code),
  error: visibleError(row),
  resultSummary: row.result_summary ?? null,
  pid: num(row.pid),
  ...memoryOutcome(row),
  ...failureKind(row),
  ...branchOutcome(jobMetadata(row)),
  ...reviewOutcome(row),
});

/**
 * Maps a `jobs` row for the node that leased it, with its lease token.
 *
 * @param {Row} row - The row
 * @returns {LeasedJob} The job and its lease token
 */
export const toLeasedJob = row => ({
  ...toJob(row),
  leaseToken: row.lease_token,
  ...(row.memory_estimate !== null &&
    row.memory_estimate !== undefined && {
      memoryEstimate: Number(row.memory_estimate),
      memoryCeiling: Number(row.memory_ceiling),
    }),
});
/** A fix that could not use the branch of its series was pushed to its own.
 * @param {Row} row - Leased job
 * @param {Record<string,unknown>} metadata - Result of this run
 * @returns {string|null} The branch that has the commit */
const pushedBranch = (row, { pushed, mergeBranch }) =>
  pushed === true && mergeBranch === ownBranch(row.id)
    ? mergeBranch
    : (row.branch ?? null);

/** What a run reports about itself. A completion sets no other metadata: the
 * rest belongs to the queue. */
const RESULT_KEYS = [
  'accountId',
  'acp',
  'baseCommit',
  'checkProblems',
  'checkRuns',
  'checksLeftOut',
  'commit',
  'committed',
  'commits',
  'diffStat',
  'gateChecks',
  'gateCommit',
  'gatePassed',
  'gitError',
  'landedTip',
  'launcher',
  'leftBehindTip',
  'mergeBranch',
  'mergeReport',
  'mergeSource',
  'pullRequest',
  'pushSkipped',
  'pushed',
  'repairModel',
  'replay',
  'reportedModel',
  'reportedModels',
  'repositoryIdentity',
  'reviewAccountId',
  'reviewFiles',
  'sessionId',
  'sourceWrite',
  'sourceWriteError',
  'subjectBody',
  'targetCommit',
  'targetConflicts',
  'testedContent',
  'testsKept',
  'testsOnlyFix',
  'worktree',
];

/** Those that are about one run: an earlier run's value does not stay. */
const RUN_KEYS = new Set([
  'baseCommit',
  'checkProblems',
  'checkRuns',
  'checksLeftOut',
  'commit',
  'committed',
  'diffStat',
  'gateChecks',
  'gateCommit',
  'gatePassed',
  'landedTip',
  'leftBehindTip',
  'mergeBranch',
  'mergeReport',
  'mergeSource',
  'pullRequest',
  'pushed',
  'repairModel',
  'replay',
  'reportedModel',
  'reportedModels',
  'reviewFiles',
  'subjectBody',
  'targetCommit',
  'targetConflicts',
  'testedContent',
  'testsKept',
  'testsOnlyFix',
]);

/**
 * Never accept evidence supplied as enqueue metadata.
 * @param {Row} row - Leased job
 * @param {JobResult} result - Executor outcome
 * @returns {{ branch: string | null, metadata: Record<string, any>, pushError:
 * string | null, pushSkipped: 'project-disabled' | null, round?: Round }} The
 * outcome and any structured review findings for completion
 */
export function completionOutcome(row, result) {
  const previous = fromJson(row.metadata, {});
  const reported = result.metadata ?? {};
  const metadata = { ...previous };
  for (const key of RESULT_KEYS) {
    if (RUN_KEYS.has(key) || Object.hasOwn(reported, key)) {
      metadata[key] = reported[key];
    }
  }
  metadata.model = modelId.safeParse(reported.model).data;

  // Only another attempt reads these, and a folder can have hundreds.
  delete metadata.finalCommits?.others;
  if (row.created_by === 'merge-queue') {
    delete metadata.comparison;
  }

  const round =
    row.kind === 'review'
      ? recordReviewOutcome(row, result, metadata, previous.reviewCommit)
      : undefined;
  return {
    ...branchOutcome(metadata),
    branch: pushedBranch(row, metadata),
    round,
  };
}

/** Records the review verdict using the commit from stored evidence.
 * @param {Row} row - Leased review
 * @param {JobResult} result - Executor outcome
 * @param {Record<string,unknown>} metadata - Output metadata
 * @param {unknown} reviewCommit - Stored review commit
 * @returns {Round|undefined} Validated findings for completion
 */
const recordReviewOutcome = (row, result, metadata, reviewCommit) => {
  const text = result.resultText || result.resultSummary || '';
  metadata.reviewAccountId =
    typeof result.metadata?.reviewAccountId === 'string'
      ? result.metadata.reviewAccountId
      : null;
  metadata.reviewCommit = reviewCommit;
  const { findings, ...parsed } = reviewEvidence(
    { ...row, reviewFiles: metadata.reviewFiles },
    text,
    metadata.reviewCommit,
    metadata.baseCommit
  );
  delete metadata.reviewFailure;
  delete metadata.ignoredReviewFiles;
  Object.assign(metadata, parsed);
  delete metadata.classifiedReview;
  metadata.reviewBlocked =
    (!metadata.reviewCommit && /^BLOCKER\b/im.test(text)) ||
    parsed.blockers.length > 0 ||
    Boolean(metadata.reviewCommit && !parsed.reviewedSha);
  if (findings && parsed.reviewedSha) {
    return {
      ...parsed,
      findings,
      reviewId: row.id,
      workId: row.parent_id,
      head: parsed.reviewedSha,
    };
  }
};

/**
 * Use the same report format at completion and when reading persisted evidence.
 * @param {Row & {reviewFiles?:unknown}} row - Review job, with the executor diff when known
 * @param {string} text - Full report or stored summary
 * @param {unknown} expected - Reviewed head
 * @param {unknown} actual - Executor checkout
 * @returns {ReturnType<typeof parseVerdict> & {findings?: FindingDecision[]}}
 * The verdict with any validated findings
 */
function reviewEvidence(row, text, expected, actual) {
  if (
    row.review_root ||
    row.created_by === 'review-autopilot' ||
    fromJson(row.metadata, {}).automaticReviewFormat === true ||
    /(?:^|\n)VERDICT: /.test(text)
  ) {
    if (
      /^```vespiary-review\r?$/m.test(text) &&
      !/\nVERDICT: [^\n]+$/.test(text.trimEnd())
    ) {
      const prose = withoutPlan(text, row.prompt);
      return findingsVerdict(prose, expected, actual, row.reviewFiles);
    }
    return structuredVerdict(text, expected, actual);
  }
  return parseVerdict(text, expected, actual);
}

/** Read the verdict fields kept with a review result.
 * @param {Row & {reviewFiles?:unknown}} row - Review job and its executor diff
 * @param {string} text - Full report or stored summary
 * @param {unknown} expected - Reviewed head
 * @param {unknown} actual - Executor checkout
 * @returns {ReturnType<typeof parseVerdict>} The verdict with its findings as text */
export function parseReview(row, text, expected, actual) {
  const { findings: _, ...verdict } = reviewEvidence(
    row,
    text,
    expected,
    actual
  );
  return verdict;
}
