import { z } from 'zod';

import {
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
    description: `Each section with its version. ${UNREADABLE}`,
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/settings/schema`,
    id: 'getSettingsSchema',
    tag: 'Settings',
    summary: 'Read the JSON Schema of every section',
    description:
      'The input shape of each section, which the dashboard renders forms from and the CLI checks paths against.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/settings/:section`,
    id: 'getSettingsSection',
    tag: 'Settings',
    summary: 'Read a settings section',
    description: `The section with its version, which the \`ETag\` header carries too. An unknown section is a 400. ${UNREADABLE}`,
    roles: READ,
    params: sectionParams,
  },
  {
    method: 'PATCH',
    path: `${V1}/settings`,
    id: 'patchSettings',
    tag: 'Settings',
    summary: 'Change several sections at once',
    description: `A JSON merge patch per section, keyed by section. All sections are validated together and saved in one transaction. ${FORCE}`,
    headers: [
      {
        name: 'If-Match',
        description: 'One tag per section, e.g. `"orchestrator:2", "swarm:4"`.',
      },
    ],
    roles: ADMIN,
    query: writeQuery,
    body: objectBody,
  },
  {
    method: 'PATCH',
    path: `${V1}/settings/:section`,
    id: 'patchSettingsSection',
    tag: 'Settings',
    summary: 'Change a section',
    description: `A JSON merge patch of the section: the keys to change, in the shape \`PUT\` shows for it and \`GET /settings/schema\` gives. ${FORCE}`,
    roles: ADMIN,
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
    description: `The body is the whole section, in its shape below, which \`GET /settings/schema\` gives too. Unreadable chat settings are only replaced without \`If-Match\`, or by \`{}\`. ${FORCE}`,
    roles: ADMIN,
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

/** @type {Operation[]} */
const PEOPLE = [
  {
    method: 'GET',
    path: `${V1}/people`,
    id: 'listPeople',
    tag: 'People',
    summary: 'List people',
    description:
      'With their roles, `aliases`, `description`, chat identities and `permissions` (`null` for those of their roles). ' +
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
      'By id or name. As in the list, only an admin gets `identities`; anyone else gets `platforms`.',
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
    roles: ADMIN,
    body: personCreate,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/people/:id`,
    id: 'updatePerson',
    tag: 'People',
    summary: 'Change a person',
    roles: ADMIN,
    params: idParams,
    body: personUpdate,
  },
  {
    method: 'DELETE',
    path: `${V1}/people/:id`,
    id: 'deletePerson',
    tag: 'People',
    summary: 'Remove a person',
    description:
      "Requires the person ID. Names are no longer accepted. With their passkeys, those passkeys' sessions, their open invites and the API tokens they made. A passkey session cannot remove the person who holds the last passkeys (409).",
    roles: ADMIN,
    params: idParams,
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
      "Never their values. `all=1` lists revoked ones too. `createdBy` is the name of the person who made the token, `cli` for one made on the server, or null when that is unknown. A person's tokens end when they stop being an owner or are removed, except a `node` token a machine has joined with.",
    roles: ADMIN,
    query: tokensQuery,
  },
  {
    method: 'POST',
    path: `${V1}/tokens`,
    id: 'createToken',
    tag: 'Tokens',
    summary: 'Create an API token',
    description:
      'The answer has the token, once. A scope starting with `oauth:` is refused: only MCP clients that sign in have one.',
    roles: ADMIN,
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
