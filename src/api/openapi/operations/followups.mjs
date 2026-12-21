import { idParams } from '#api/helpers.mjs';
import {
  jobInput,
  dismissInput,
  exportInput,
  followupQuery,
} from '#api/routes/followups.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @type {import('../types.d.ts').Operation[]} */
export const FOLLOWUP_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/followups/job`,
    id: 'queueReviewFollowups',
    tag: 'Jobs',
    roles: ADMIN,
    body: jobInput,
    summary: 'Queue one job for open review follow-ups in one project',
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
