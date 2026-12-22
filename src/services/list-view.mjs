import { z } from 'zod';

import { APPROVAL_SUMMARY_KEYS, MAX_SUMMARY_DETAIL } from './constants.mjs';

/** @import { Approval, Job, JobLink } from './types.d.ts' */

/**
 * How much of each row a list carries: everything (the default, as before
 * there was a choice), or what a row of a list shows.
 */
export const listView = z.enum(['full', 'summary']).optional();

/** The metadata a row of jobs shows or decides its actions by. */
const JOB_METADATA = [
  'accountFailover',
  'baseCommit',
  'commit',
  'commits',
  'fallback',
  'model',
  'pushed',
  'rerunIssuesOmitted',
  'rerunOf',
  'reviewRound',
  'runnerHold',
  'sourceWrite',
  'sourceWriteError',
  'usedAccountId',
  'verdict',
];

/** What a row says of its review loop, without the rounds and findings. */
const JOB_AUTOPILOT = /** @type {const} */ ([
  'root',
  'rootTitle',
  'status',
  'policy',
  'round',
  'limit',
  'automatic',
  'counts',
  'trend',
  'workId',
  'reviewId',
  'approvalId',
]);

/**
 * The named fields of an object that it has.
 *
 * @param {Record<string, any>} source - The object
 * @param {readonly string[]} names - The fields
 * @returns {Record<string, any>} A copy with only those
 */
const pick = (source, names) =>
  Object.fromEntries(
    names.flatMap(name =>
      source[name] === undefined ? [] : [[name, source[name]]]
    )
  );

/**
 * A job as a list shows it: without its prompt, result, error, review rounds
 * and the other direction of its relations, which `GET /jobs/:id` has.
 *
 * @template {Job} T
 * @param {T} job - The job
 * @returns {Omit<T, 'prompt' | 'resultSummary' | 'error' | 'relatedJobs' | 'followUps'>}
 * The row
 */
const jobSummaryView = job => {
  const {
    prompt: _prompt,
    resultSummary: _resultSummary,
    error: _error,
    relatedJobs: _relatedJobs,
    followUps: _followUps,
    ...row
  } = job;

  return {
    ...row,
    metadata: pick(job.metadata, JOB_METADATA),
    ...(job.children && {
      children: job.children.map(
        ({ id, state }) => /** @type {JobLink} */ ({ id, state })
      ),
    }),
    ...(job.autopilot && { autopilot: pick(job.autopilot, JOB_AUTOPILOT) }),
  };
};

/**
 * An approval as a list shows it: the parts of its detail that are long, such
 * as a review's report and rounds, are left out and named in `omitted`. What
 * says what approving does, and the choices, always stay.
 *
 * @param {Approval} approval - The approval
 * @returns {Approval & { omitted?: string[] }} The row
 */
const approvalSummaryView = approval => {
  const omitted = Object.entries(approval.detail).flatMap(([key, value]) =>
    !APPROVAL_SUMMARY_KEYS.has(key) &&
    (JSON.stringify(value)?.length ?? 0) > MAX_SUMMARY_DETAIL
      ? [key]
      : []
  );

  if (omitted.length === 0) {
    return approval;
  }

  const detail = { ...approval.detail };

  for (const key of omitted) {
    delete detail[key];
  }

  return { ...approval, detail, omitted };
};

/**
 * A page of jobs in the view asked for.
 *
 * @param {Job[]} jobs - The jobs
 * @param {'full' | 'summary'} [view] - The view, full by default
 * @returns {ReturnType<typeof jobSummaryView>[]} The rows
 */
export const viewJobs = (jobs, view) =>
  view === 'summary' ? jobs.map(jobSummaryView) : jobs;

/**
 * A list of approvals in the view asked for.
 *
 * @param {Approval[]} approvals - The approvals
 * @param {'full' | 'summary'} [view] - The view, full by default
 * @returns {Approval[]} The rows
 */
export const viewApprovals = (approvals, view) =>
  view === 'summary' ? approvals.map(approvalSummaryView) : approvals;
