import { z } from 'zod';

import { createBody as secretBody, rotateBody } from '#api/routes/secrets.mjs';
import {
  objectBody,
  sectionParams,
  writeQuery,
} from '#api/routes/settings.mjs';
import { convertBody } from '#api/routes/token-conversion.mjs';
import {
  allowBody,
  createBody as tokenBody,
  editBody as tokenEditBody,
  listQuery as tokensQuery,
} from '#api/routes/tokens.mjs';
import { idParams } from '#api/validation.mjs';
import { SECTION_SCHEMAS, SETTINGS_SECTIONS } from '#config/settings.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';
import { IDENTITY_OPERATIONS } from './identities.mjs';
import { PEOPLE } from './people.mjs';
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

/** @type {Operation[]} */
const TOKENS = [
  {
    method: 'GET',
    path: `${V1}/tokens`,
    id: 'listTokens',
    tag: 'Tokens',
    summary: 'List API tokens',
    description:
      "Never their values. `all=1` lists revoked ones too. `person` is whose the token is, and `permissions` what it may do of what they may. `access` is its [switches](security.md#switches), null for one from before them; `switches` is what either shows as switches, and `losesLandings` is true where saving them as shown would end its approving of landings. One with a `role` instead belongs to nobody or, as `person`, to the owner who made it, and `retired` is true once it no longer works, with `convertibleTo` when it can be converted: the most it may then get (`convertibleSwitches` is that as switches for you, left out where every switch you hold is open); `createdBy` is their name, `cli` for one made on the server, or null when that is unknown. A person's tokens end when they are removed, and those with `owner` when they stop being one; a `node` token a machine has joined with stays. `used` is there for a token that was seen: `sources`, the addresses it was used from, latest first, each with the client's name as the caller sent it (`relayed` when the request carried forwarding headers from an address that is not trusted), `activity`, its requests of the last 30 days by kind (`wouldHold` counting those the guard only reported), and `held`, what it refused in the last 7 days and nobody allowed. `reportsUntil` is there while, after an upgrade, an unknown address is only reported. It is saved every few seconds and is no boundary ([security](security.md#the-token-guard)).",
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
    method: 'GET',
    path: `${V1}/tokens/access`,
    id: 'getTokenSwitches',
    tag: 'Tokens',
    summary: 'List the switches of a token',
    description:
      'The rows, each with its words and what its `read` and `write` switch lend (`perms`), where they count and what they `need`. `defaults` are on for a new token, `held` are the ones the caller can turn on, and `owner` says whether they may give everything an owner can do.',
    roles: ADMIN,
    own: true,
  },
  {
    method: 'PATCH',
    path: `${V1}/tokens/:id`,
    id: 'editToken',
    tag: 'Tokens',
    summary: 'Change the switches of a token',
    description:
      'Your own token; the server changes anybody’s. It keeps its value, and what it had open ends. A change that lets it reach more takes your passkey; taking away takes none. No token can, an owner’s neither. Versions from before switches refuse the token from then on.',
    roles: ADMIN,
    own: true,
    noToken: true,
    params: idParams,
    body: tokenEditBody,
  },
  {
    method: 'POST',
    path: `${V1}/tokens/:id/convert`,
    id: 'convertToken',
    tag: 'Tokens',
    summary: 'Turn an old role token into a person’s',
    description:
      'For a token made by hand with the role `observer`, `operator` or `admin` that no longer works since 0.3.0 and is neither revoked nor expired (`convertibleTo` in the list). A token that a person made, who has its value, can only become theirs: anybody else gets a 403. Its program keeps the same value, which then acts as the person: it reads their private chats and counts as their approval where its list allows, landings included. Work it queued before stays work that nobody can tell who asked for. Join codes made with it that no machine used, and file drops it queued that still wait, end. The answer counts them as `joinCodes` and `drops`.',
    roles: ADMIN,
    noToken: true,
    params: idParams,
    body: convertBody,
  },
  {
    method: 'POST',
    path: `${V1}/tokens/:id/allow`,
    id: 'allowToken',
    tag: 'Tokens',
    summary: 'Let a token act from an address',
    description:
      'What the [token guard](security.md#the-token-guard) held there then goes through. The token was used or held at the address before. No token can do this, whatever it may do: an owner, or the person the token belongs to, does, with a passkey.',
    roles: ADMIN,
    own: true,
    noToken: true,
    params: idParams,
    body: allowBody,
    status: 204,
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
  ...IDENTITY_OPERATIONS,
  ...TOKENS,
];
