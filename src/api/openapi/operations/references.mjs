import { commentsQuery, commentsBody } from '#api/routes/job-comments.mjs';
import { referenceQuery, referenceSearch } from '#api/routes/references.mjs';
import { idParams } from '#api/validation.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/** @type {Operation[]} */
export const REFERENCE_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/jobs/:id/comments`,
    id: 'listJobComments',
    tag: 'Jobs',
    summary: 'List job comments',
    roles: READ,
    projects: 'scoped',
    query: commentsQuery,
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/jobs/:id/comments`,
    id: 'postJobComment',
    tag: 'Jobs',
    summary: 'Post a job comment',
    roles: ADMIN,
    action: 'request',
    projects: 'scoped',
    body: commentsBody,
    params: idParams,
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/references/resolve`,
    id: 'resolveReference',
    tag: 'Chat',
    summary: 'Resolve a reference',
    description:
      'Returns repository metadata only for readable projects with configured forge grants, or a public mention profile.',
    roles: ['admin', 'observer', 'operator'],
    projects: 'scoped',
    query: referenceQuery,
  },
  {
    method: 'GET',
    path: `${V1}/references/search`,
    id: 'searchReferences',
    tag: 'Chat',
    summary: 'Search for references',
    description:
      'Searches readable repositories or the Vespiary people and orchestrator directory.',
    roles: ['admin', 'observer', 'operator'],
    projects: 'scoped',
    query: referenceSearch,
  },
];
