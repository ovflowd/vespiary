import { z } from 'zod';

import { groupsBody } from '#api/routes/members.mjs';
import {
  gitParams,
  identityBody,
  identityParams,
  linkCodeBody,
} from '#api/routes/people.mjs';
import { createBody as secretBody, rotateBody } from '#api/routes/secrets.mjs';
import {
  objectBody,
  sectionParams,
  writeQuery,
} from '#api/routes/settings.mjs';
import {
  createBody as tokenBody,
  listQuery as tokensQuery,
} from '#api/routes/tokens.mjs';
import { idParams } from '#api/validation.mjs';
import { SECTION_SCHEMAS, SETTINGS_SECTIONS } from '#config/settings.mjs';
import {
  createSchema as personCreate,
  updateSchema as personUpdate,
} from '#services/people.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';
import { PROJECTS } from './projects.mjs';

/** @import { Operation } from '../types.d.ts' */

const FORCE =
  'A change that would end live work, such as turning Codex runners off while they run, needs `force=true`.';

/** `If-Match`, which the section writes honour. */
const IF_MATCH = {
  name: 'If-Match',
  description:
    'The section\'s `ETag`, such as `"3"`. A 409 response carries the current value and revision.',
};

const FROM_PRIMARY =
  'On a satellite, `fromPrimary` is what its primary sets of a section, which holds for its jobs too.';

const UNREADABLE =
  '`unreadable: true` marks chat settings that a newer Vespiary saved and this version cannot read: `value` then holds the defaults, and changes are refused.';

/**
 * A whole section, one of the shapes of `GET /settings/schema`, each titled
 * with its section. The route checks it against the section's schema.
 */
const sectionBody = z.union(
  SETTINGS_SECTIONS.map(section =>
    SECTION_SCHEMAS[section].meta({ title: section })
  )
);

/** @type {Operation[]} */
const SETTINGS = [
  {
    method: 'GET',
    path: `${V1}/settings`,
    id: 'listSettings',
    tag: 'Settings',
    summary: 'Read every settings section',
    description: `Each section with its version. ${FROM_PRIMARY} ${UNREADABLE}`,
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/settings/schema`,
    id: 'getSettingsSchema',
    tag: 'Settings',
    summary: 'Read the JSON Schema of every section',
    description:
      'The input shape of each section, which the dashboard renders forms from and the CLI checks paths against. `managers` says what a person who manages every project may set: the paths under `open` that are not under `owners`.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/settings/:section`,
    id: 'getSettingsSection',
    tag: 'Settings',
    summary: 'Read a settings section',
    description: `The section with its version, which the \`ETag\` header carries too. An unknown section is a 400. ${FROM_PRIMARY} ${UNREADABLE}`,
    roles: READ,
    params: sectionParams,
  },
  {
    method: 'PATCH',
    path: `${V1}/settings`,
    id: 'patchSettings',
    tag: 'Settings',
    summary: 'Change several sections at once',
    description: `A JSON merge patch per section, keyed by section. All sections are validated together and saved in one transaction. ${FORCE} Also a dashboard person who manages every project, for the settings that run no command, name no server and weaken no protection.`,
    headers: [
      {
        name: 'If-Match',
        description: 'One tag per section, e.g. `"orchestrator:2", "swarm:4"`.',
      },
    ],
    roles: ADMIN,
    person:
      "may `manage` in every project, for the settings that are not an owner's",
    query: writeQuery,
    body: objectBody,
  },
  {
    method: 'PATCH',
    path: `${V1}/settings/:section`,
    id: 'patchSettingsSection',
    tag: 'Settings',
    summary: 'Change a section',
    description: `A JSON merge patch of the section: the keys to change, in the shape \`PUT\` shows for it and \`GET /settings/schema\` gives. ${FORCE} Also a dashboard person who manages every project, for the settings that run no command, name no server and weaken no protection.`,
    roles: ADMIN,
    person:
      "may `manage` in every project, for the settings that are not an owner's",
    params: sectionParams,
    query: writeQuery,
    headers: [IF_MATCH],
    body: objectBody,
  },
  {
    method: 'PUT',
    path: `${V1}/settings/:section`,
    id: 'replaceSettingsSection',
    tag: 'Settings',
    summary: 'Replace a section',
    description: `The body is the whole section, in its shape below, which \`GET /settings/schema\` gives too. Unreadable chat settings are only replaced without \`If-Match\`, or by \`{}\`. ${FORCE} Also a dashboard person who manages every project, for the settings that run no command, name no server and weaken no protection.`,
    roles: ADMIN,
    person:
      "may `manage` in every project, for the settings that are not an owner's",
    params: sectionParams,
    query: writeQuery,
    headers: [IF_MATCH],
    body: sectionBody,
  },
];

/** @type {Operation[]} */
const SECRETS = [
  {
    method: 'GET',
    path: `${V1}/secrets`,
    id: 'listSecrets',
    tag: 'Secrets',
    summary: 'List secrets',
    description: 'Their ids, kinds and labels, never their values.',
    roles: ADMIN,
  },
  {
    method: 'GET',
    path: `${V1}/secrets/:id`,
    id: 'getSecret',
    tag: 'Secrets',
    summary: "Read a secret's metadata",
    roles: ADMIN,
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/secrets`,
    id: 'createSecret',
    tag: 'Secrets',
    summary: 'Store a secret',
    description:
      'Encrypted under the master key. The answer has its id, never the value.',
    roles: ADMIN,
    body: secretBody,
    status: 201,
  },
  {
    method: 'PUT',
    path: `${V1}/secrets/:id`,
    id: 'rotateSecret',
    tag: 'Secrets',
    summary: "Replace a secret's value",
    roles: ADMIN,
    params: idParams,
    body: rotateBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/secrets/:id`,
    id: 'deleteSecret',
    tag: 'Secrets',
    summary: 'Delete a secret',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
];

const GROUPS_BODY =
  '`groups` names each group once, by id or name, with its `projects`, by id or name, or `null` for every project. ' +
  '`roles` are groups for every project: `member` is Triage, `observer` is Read. ' +
  '`permissions` limits their chats and channels; with `actions` it is a list of their own instead of any group, which cannot go with `groups`. ' +
  'Somebody in no group, or in groups that say more than roles can, only takes such a list together with `roles`, ' +
  'and the `roles` they are shown with only together with such a list or with `permissions: null`.';

/** @type {Operation[]} */
const PEOPLE = [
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
      'Chat identities are phone numbers and account ids, so only an admin gets `identities`, and `identityNames`, ' +
      'the display name and username behind each by `platform:id`; anyone else gets ' +
      '`platforms`, the chat platforms that reach the person.',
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
      'By id or name. As in the list, only an admin gets `identities`; anyone else gets `platforms`. An admin also gets `git`: the host and login of each Git account the person connected for themselves.',
    roles: READ,
    projects: 'whole',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/people`,
    id: 'createPerson',
    tag: 'People',
    summary: 'Add a person',
    description: `A \`member\` unless \`roles\` or \`groups\` say otherwise. ${GROUPS_BODY} Also a dashboard person who manages every project, who may send only \`name\`, \`aliases\`, \`description\` and \`groups\`, and give no more than they hold: never \`Owner\` or \`Admin\`.`,
    roles: ADMIN,
    person: 'may `manage` in every project',
    body: personCreate,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/people/:id`,
    id: 'updatePerson',
    tag: 'People',
    summary: 'Change a person',
    description: `\`groups\` replaces all of them, and an empty list leaves nothing, not even reading. ${GROUPS_BODY}`,
    roles: ADMIN,
    params: idParams,
    body: personUpdate,
  },
  {
    method: 'PUT',
    path: `${V1}/people/:id/groups`,
    id: 'setPersonGroups',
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
    tag: 'People',
    summary: "Remove a person's own Git account",
    description:
      'By the ids of both, with its credential. Only the person can connect or change one.',
    roles: ADMIN,
    params: gitParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/people/:id/identities`,
    id: 'linkIdentity',
    tag: 'People',
    summary: 'Link a chat identity to a person',
    roles: ADMIN,
    params: idParams,
    body: identityBody,
    status: 201,
  },
  {
    method: 'DELETE',
    path: `${V1}/people/:id/identities/:platform/:platformId`,
    id: 'unlinkIdentity',
    tag: 'People',
    summary: 'Unlink a chat identity by person ID',
    roles: ADMIN,
    params: identityParams,
  },
  {
    method: 'POST',
    path: `${V1}/people/:id/link-code`,
    id: 'createLinkCode',
    tag: 'People',
    summary: 'Create a link code',
    description:
      'A code the person sends from chat to link that identity to them.',
    roles: ADMIN,
    params: idParams,
    body: linkCodeBody,
    status: 201,
  },
];

/** @type {Operation[]} */
const TOKENS = [
  {
    method: 'GET',
    path: `${V1}/tokens`,
    id: 'listTokens',
    tag: 'Tokens',
    summary: 'List API tokens',
    description:
      "Never their values. `all=1` lists revoked ones too. `person` is whose the token is, and `permissions` what it may do of what they may. One with a `role` instead belongs to nobody or, as `person`, to the owner who made it, and `retired` is true once it no longer works; `createdBy` is their name, `cli` for one made on the server, or null when that is unknown. A person's tokens end when they are removed, and those with `owner` when they stop being one; a `node` token a machine has joined with stays.",
    roles: ADMIN,
    own: true,
    query: tokensQuery,
  },
  {
    method: 'POST',
    path: `${V1}/tokens`,
    id: 'createToken',
    tag: 'Tokens',
    summary: 'Create an API token',
    description:
      'No token can make one, whatever it may do. The answer has the token, once. It acts as the signed-in person, wherever they may go, and can never do more than they can at that moment. A permission they do not have is refused. A scope starting with `oauth:` is refused: only MCP clients that sign in have one.',
    roles: ADMIN,
    own: true,
    body: tokenBody,
    status: 201,
  },
  {
    method: 'DELETE',
    path: `${V1}/tokens/:id`,
    id: 'revokeToken',
    tag: 'Tokens',
    summary: 'Revoke an API token',
    roles: ADMIN,
    own: true,
    params: idParams,
    status: 204,
  },
];

/** @type {Operation[]} */
export const CONFIG_OPERATIONS = [
  ...SETTINGS,
  ...SECRETS,
  ...PROJECTS,
  ...PEOPLE,
  ...TOKENS,
];
