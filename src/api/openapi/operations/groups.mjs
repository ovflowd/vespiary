import { idParams } from '#api/validation.mjs';
import { createGroupSchema, updateGroupSchema } from '#services/groups.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * What people may do, by name.
 *
 * @type {Operation[]}
 */
export const GROUP_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/groups`,
    id: 'listGroups',
    tag: 'People',
    summary: 'List groups',
    description:
      'What each group allows. Those with `builtIn` always exist and never change. In which groups somebody is, and for which projects, is in `GET /people`.',
    roles: READ,
    projects: 'whole',
  },
  {
    method: 'POST',
    path: `${V1}/groups`,
    id: 'createGroup',
    noToken: true,
    tag: 'People',
    summary: 'Make a group',
    roles: ADMIN,
    body: createGroupSchema,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/groups/:id`,
    id: 'updateGroup',
    noToken: true,
    tag: 'People',
    summary: 'Change a group',
    description:
      'It counts at once for everybody in it, and ends what they have open. A built-in group is a 409.',
    roles: ADMIN,
    params: idParams,
    body: updateGroupSchema,
  },
  {
    method: 'DELETE',
    path: `${V1}/groups/:id`,
    id: 'deleteGroup',
    noToken: true,
    tag: 'People',
    summary: 'Delete a group',
    description:
      'A group with people in it is a 409 that names them. So is a built-in one.',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
];
