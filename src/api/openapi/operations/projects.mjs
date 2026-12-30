import { listQuery, restoreQuery } from '#api/routes/projects.mjs';
import { idParams } from '#api/validation.mjs';
import {
  createSchema as projectCreate,
  updateSchema as projectUpdate,
} from '#services/projects.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const restoreCi =
  'Seed restore uses `restoreLegacyCi=true` to preserve an old providerOverrides.ci value for re-export. Legacy values do not control CI.';

/** @type {Operation[]} */
export const PROJECTS = [
  {
    method: 'GET',
    path: `${V1}/projects`,
    id: 'listProjects',
    tag: 'Projects',
    summary: 'List projects',
    description:
      'Admins can include legacy CI values in provider overrides with `includeLegacyCi=true` when exporting settings.',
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
      'By id or name. `installCommand` installs its packages, or is null if the clone on this node has no `package.json`.',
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
    description: `For a Git URL, set \`autoPush\` to true to check the host account or daemon credentials, or to an account id to check that account. An explicit \`pushBranches\` takes precedence. On a standalone node, a \`path\` project's folder must exist. After resolving symlinks, a local folder that overlaps Vespiary's data or config folder is refused. The response includes a \`warning\` naming any other projects whose folders overlap. A file project names its \`remote\` and a folder under the remote's root as \`source\`. ${restoreCi}`,
    roles: ADMIN,
    query: restoreQuery,
    body: projectCreate,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/projects/:id`,
    id: 'updateProject',
    tag: 'Projects',
    summary: 'Change a project',
    description: `Pass the project's \`version\` as \`expectedVersion\` to reject a stale edit with 409. A file project's \`sync\` is replaced whole, and it has no \`defaultBranch\`. ${restoreCi}`,
    roles: ADMIN,
    params: idParams,
    headers: [
      {
        name: 'If-Match',
        description:
          'The current project revision. A stale revision returns 409 and the current project.',
      },
    ],
    query: restoreQuery,
    body: projectUpdate,
  },
  {
    method: 'DELETE',
    path: `${V1}/projects/:id`,
    id: 'deleteProject',
    tag: 'Projects',
    summary: 'Remove a project by ID',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
];
