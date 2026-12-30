import { listQuery, writeQuery } from '#api/routes/projects.mjs';
import { idParams } from '#api/validation.mjs';
import { decision } from '#services/check-shadow.mjs';
import {
  createSchema as projectCreate,
  updateSchema as projectUpdate,
} from '#services/projects.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const restoreCi =
  'To restore an inactive legacy CI value for re-export, send `legacyCi` and omit `providerOverrides.ci`.';

/** @type {Operation[]} */
export const PROJECTS = [
  {
    method: 'GET',
    path: `${V1}/projects/:id/check-rules`,
    id: 'listCheckRules',
    tag: 'Projects',
    summary: 'List check rules, missing proof and misses',
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/projects/:id/check-rules`,
    id: 'decideCheckRule',
    tag: 'Projects',
    summary: 'Prove, trust or retire a check rule',
    description:
      'Requires a fresh passkey session. `probe` queues a job that changes files of the rule in a scratch checkout and compares what fails with what the rule selects. `trust` needs complete proof.',
    roles: ADMIN,
    sessionOnly: true,
    person: 'is an Admin or Owner for the project',
    params: idParams,
    body: decision,
  },
  {
    method: 'GET',
    path: `${V1}/projects`,
    id: 'listProjects',
    tag: 'Projects',
    summary: 'List projects',
    description:
      'Admins can include legacy CI and check selection values in provider overrides with `includeLegacyCi=true` when exporting settings.',
    query: listQuery,
    roles: READ,
    projects: 'scoped',
  },
  {
    method: 'GET',
    path: `${V1}/projects/:id`,
    id: 'getProject',
    tag: 'Projects',
    summary: 'Read a project',
    description:
      "By id or name. A commit's page on the Git host is at `commitRoot` followed by its hash; `commitRoot` is null for a project without one. The address assumes that the host has web pages; a plain SSH server has none. `installCommand` installs its packages, or is null if the clone on this node has no `package.json`.",
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/projects`,
    id: 'createProject',
    tag: 'Projects',
    summary: 'Add a project',
    description: `For a Git URL, set \`autoPush\` to true to check the host account or daemon credentials, or to an account id to check that account. An explicit \`pushBranches\` takes precedence. On a standalone node, a \`path\` project's folder must exist. After resolving symlinks, a local folder that overlaps Vespiary's data or config folder is refused. The response includes a \`warning\` naming any other projects whose folders overlap. A file project names its \`remote\` and a folder under the remote's root as \`source\`. Also a dashboard person who manages every project, who may add only a Git project on another host that no project is on, with \`autoPush: true\` at most and nothing that runs a command or weakens a check. ${restoreCi}`,
    roles: ADMIN,
    person: 'may `manage` in every project, for a hosted Git URL',
    query: writeQuery,
    body: projectCreate,
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/projects/:id/members`,
    id: 'listProjectMembers',
    tag: 'Projects',
    summary: 'List who is in which group in a project',
    description:
      'Names only, with the groups each has there, and the `groups` the caller may give.',
    roles: ADMIN,
    person: 'may `manage` in the project',
    params: idParams,
  },
  {
    method: 'PATCH',
    path: `${V1}/projects/:id`,
    id: 'updateProject',
    tag: 'Projects',
    summary: 'Change a project',
    description: `Pass the project's \`version\` as \`expectedVersion\` to reject a stale edit with 409. A file project's \`sync\` is replaced whole, and it has no \`defaultBranch\`. Also a dashboard person who manages the project, who may set only what runs no command and weakens no protection; \`labels\` and review accounts only if they manage every project. ${restoreCi}`,
    roles: ADMIN,
    person:
      "may `manage` in the project, for the fields that are not an owner's",
    params: idParams,
    headers: [
      {
        name: 'If-Match',
        description:
          'The current project revision. A stale revision returns 409 and the current project.',
      },
    ],
    query: writeQuery,
    body: projectUpdate,
  },
  {
    method: 'DELETE',
    path: `${V1}/projects/:id`,
    id: 'deleteProject',
    tag: 'Projects',
    summary: 'Remove a project by ID',
    description: 'Also a dashboard person who owns the project.',
    roles: ADMIN,
    person: 'may `own` the project',
    params: idParams,
    status: 204,
  },
];
