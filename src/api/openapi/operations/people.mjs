import { groupsBody } from '#api/routes/members.mjs';
import { gitParams } from '#api/routes/people.mjs';
import { idParams } from '#api/validation.mjs';
import {
  createSchema as personCreate,
  updateSchema as personUpdate,
} from '#services/people-schemas.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const GROUPS_BODY =
  '`groups` names each group once, by id or name, with its `projects`, by id or name, or `null` for every project. ' +
  '`roles` are groups for every project: `member` is Triage, `observer` is Read. ' +
  '`permissions` limits their chats and channels; with `actions` it is a list of their own instead of any group, which cannot go with `groups`. ' +
  'Somebody in no group, or in groups that say more than roles can, only takes such a list together with `roles`, ' +
  'and the `roles` they are shown with only together with such a list or with `permissions: null`.';

/**
 * People, their groups in projects and their chat identities.
 *
 * @type {Operation[]}
 */
export const PEOPLE = [
  {
    method: 'GET',
    path: `${V1}/people`,
    id: 'listPeople',
    tag: 'People',
    summary: 'List people',
    description:
      'With what they may do in `groups`: each with its permissions and the projects they have them in, by id and in `projectNames` by name, `null` for every one. ' +
      'Without a `group`, it is a list of actions from before groups. `roles` and `permissions` are what a version before groups reads: less where roles cannot say it. ' +
      'Also with their `aliases`, `description` and chat identities. ' +
      'Chat identities are phone numbers and account ids, so only an admin gets `identities`, `identityNames`, ' +
      'the display name and username behind each by `platform:id`, and `provenIdentities`, the `platform:id` of those ' +
      'that sent a link code and so may approve from chat; anyone else gets ' +
      '`platforms`, the chat platforms that reach the person. An admin also gets `links`: the `id`, ' +
      '`host` and `login` of each Git account the person linked to themselves.',
    roles: READ,
    projects: 'whole',
  },
  {
    method: 'GET',
    path: `${V1}/people/:id`,
    id: 'getPerson',
    tag: 'People',
    summary: 'Read a person',
    description:
      'By id or name. As in the list, only an admin gets `identities`; anyone else gets `platforms`. An admin also gets `git`: the host and login of each Git account the person connected for themselves, and `links`, as in the list.',
    roles: READ,
    projects: 'whole',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/people`,
    id: 'createPerson',
    noToken: true,
    tag: 'People',
    summary: 'Add a person',
    description: `A \`member\` unless \`roles\` or \`groups\` say otherwise. ${GROUPS_BODY} Only the unix socket may set \`identities\`. Also a dashboard person who manages every project, who may send only \`name\`, \`aliases\`, \`description\` and \`groups\`, and give no more than they hold: never \`Owner\` or \`Admin\`.`,
    roles: ADMIN,
    person: 'may `manage` in every project',
    body: personCreate,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/people/:id`,
    id: 'updatePerson',
    noToken: true,
    tag: 'People',
    summary: 'Change a person',
    description: `\`groups\` replaces all of them, and an empty list leaves nothing, not even reading. ${GROUPS_BODY} \`identities\` may only drop ids, except from the unix socket.`,
    roles: ADMIN,
    params: idParams,
    body: personUpdate,
  },
  {
    method: 'PUT',
    path: `${V1}/people/:id/groups`,
    id: 'setPersonGroups',
    noToken: true,
    tag: 'People',
    summary: "Set a person's groups in one project, or in every project",
    description:
      'The groups, by id, the person has in `project`, or in every project when it is `null`; everything else stays. By id or exact name. A person gives and takes no more than they hold: `Owner` and `Admin` only as an owner of the project.',
    roles: ADMIN,
    person: 'may `manage` there',
    params: idParams,
    body: groupsBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/people/:id`,
    id: 'deletePerson',
    noToken: true,
    tag: 'People',
    summary: 'Remove a person',
    description:
      "Requires the person ID. Names are no longer accepted. With their passkeys, those passkeys' sessions, their open invites, their own Git accounts and their API tokens. A passkey session cannot remove the person who holds the last passkeys (409). Also a dashboard person who manages every project, unless the person is an owner or an admin anywhere, may approve what belongs to no project, or has a list from before groups.",
    roles: ADMIN,
    person: 'may `manage` in every project',
    params: idParams,
    status: 204,
  },
  {
    method: 'DELETE',
    path: `${V1}/people/:id/git/:item`,
    id: 'removePersonGit',
    noToken: true,
    tag: 'People',
    summary: "Remove a person's own Git account",
    description:
      'By the ids of both, with its credential. Only the person can connect or change one.',
    roles: ADMIN,
    params: gitParams,
    status: 204,
  },
  {
    method: 'DELETE',
    path: `${V1}/people/:id/git-links/:item`,
    id: 'removePersonGitLink',
    noToken: true,
    tag: 'People',
    summary: 'Remove a Git account a person linked',
    description:
      'By the ids of both. What the host shows under that account counts as theirs no more. Only the person can link one.',
    roles: ADMIN,
    params: gitParams,
    status: 204,
  },
];
