import {
  cleanUpInput,
  jobInput,
  dismissInput,
  exportInput,
  followupQuery,
} from '#api/routes/followups.mjs';
import { idParams } from '#api/validation.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/** @type {Operation[]} */
export const FOLLOWUP_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/followups/job`,
    id: 'queueReviewFollowups',
    tag: 'Jobs',
    roles: ADMIN,
    body: jobInput,
    summary: 'Queue one job for open review follow-ups in one project',
    description: 'Takes `steer` in that project.',
  },
  {
    method: 'POST',
    path: `${V1}/followups/clean-up`,
    id: 'cleanUpReviewFollowups',
    tag: 'Jobs',
    roles: ADMIN,
    body: cleanUpInput,
    summary: 'Queue one job that checks and fixes up to 20 related follow-ups',
    description:
      'The job closes what the target already fixed, with evidence, and fixes the rest on one branch. One such job runs per project at a time. Answers 409 while one runs or when nothing is open. Takes `manage` in every project.',
  },
  {
    method: 'GET',
    path: `${V1}/followups`,
    id: 'listReviewFollowups',
    tag: 'Jobs',
    roles: READ,
    projects: 'scoped',
    query: followupQuery,
    summary: 'List registered review follow-ups',
    description:
      'With `for`, only what needs a person (`person`), what agents can do (`agents`) or known failed checks (`checks`). Every answer has the open counts and the clean-up jobs that run.',
  },
  {
    method: 'GET',
    path: `${V1}/followups/:id`,
    id: 'getReviewFollowup',
    tag: 'Jobs',
    roles: READ,
    projects: 'scoped',
    params: idParams,
    summary: 'Read one review follow-up',
  },
  {
    method: 'POST',
    path: `${V1}/followups/:id/dismiss`,
    id: 'dismissReviewFollowup',
    tag: 'Jobs',
    roles: ADMIN,
    params: idParams,
    body: dismissInput,
    summary: 'Dismiss a review follow-up',
    description: 'Takes `steer` in its project.',
  },
  {
    method: 'POST',
    path: `${V1}/followups/:id/export`,
    id: 'exportReviewFollowup',
    tag: 'Jobs',
    roles: ADMIN,
    params: idParams,
    body: exportInput,
    summary: 'Export a review follow-up to Markdown or the connected git host',
    description: 'Takes `manage` in its project.',
  },
  {
    method: 'GET',
    path: `${V1}/review/metrics`,
    id: 'getReviewMetrics',
    tag: 'Jobs',
    roles: READ,
    projects: 'scoped',
    summary: 'Read work item progress and convergence metrics',
  },
];
