import {
  ceremonyBody,
  codeBody,
  inviteBody,
  inviteParams,
  loginOptionsBody,
  loginVerifyBody,
  passkeyParams,
  passkeyUpdateBody,
  registerOptionsBody,
  sessionParams,
} from '#api/auth/schemas.mjs';
import { auditEntrySchema } from '#security/audit.mjs';
import { auditQuery, checkBody } from '#security/routes.mjs';
import { wizardBody } from '#services/web-setup.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, ORCHESTRATOR_OR_AGENT, PUBLIC, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const LIMITED =
  'Has a lower rate limit of its own than the rest of the API, per client address.';

/** @type {Operation[]} */
const SECURITY = [
  {
    method: 'GET',
    path: `${V1}/security/gate`,
    id: 'getGate',
    tag: 'Security',
    summary: "Read the confirmation gate's config and rules",
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/security/gate/check`,
    id: 'checkGate',
    tag: 'Security',
    summary: 'Dry-run the gate on a command or path',
    description:
      'Which rules a Bash `command`, or another tool on a `path`, matches. The gate still denies an `ask` if an approver could not read the whole command. Changes nothing, so the read roles may ask.',
    roles: READ,
    body: checkBody,
  },
  {
    method: 'GET',
    path: `${V1}/security/gate/audit`,
    id: 'readGateAudit',
    tag: 'Security',
    summary: "Read the gate's log",
    description:
      'Its last `tail` decisions. Also a person who manages every project.',
    roles: ADMIN,
    query: auditQuery,
  },
  {
    method: 'POST',
    path: `${V1}/security/gate/audit`,
    id: 'recordGateDecision',
    tag: 'Security',
    summary: 'Report a gate decision',
    description:
      "What a gate hook sends. The daemon logs it with its own time and, for a job's token, the token's job.",
    roles: ORCHESTRATOR_OR_AGENT,
    body: auditEntrySchema,
  },
  {
    method: 'GET',
    path: `${V1}/security/signer`,
    id: 'getSigner',
    tag: 'Security',
    summary: "Read the commit signer's state",
    roles: READ,
  },
];

/** @type {Operation[]} */
const SIGN_IN = [
  {
    method: 'GET',
    path: `${V1}/auth/profile`,
    id: 'getOwnProfile',
    projects: 'scoped',
    tag: 'Sign-in',
    summary: 'Read your People profile, passkeys and sessions',
    description:
      'With the open links that add a passkey for you (`invites`). Requires a dashboard session linked to a person. Returns 404 for other callers with read access.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/auth/state`,
    id: 'getAuthState',
    tag: 'Sign-in',
    summary: 'Read the sign-in state',
    description:
      "Whether setup is complete, whether the caller is signed in and as whom, what the dashboard lets them do (`user.rights`: `admin`, the person `actions` and `projects` of all their groups, and `groups` with those of each, as an action counts in the projects of its own group; each project by both its id and its name), and the instance's name. Never cached.",
    roles: PUBLIC,
  },
  {
    method: 'POST',
    path: `${V1}/auth/setup/check`,
    id: 'checkSetupCode',
    tag: 'Sign-in',
    summary: 'Check a setup code',
    description: `A right code also gets the owners (\`owners\`), one of whom the first passkey may be for, and the platforms with a chat channel (\`platforms\`). ${LIMITED}`,
    roles: PUBLIC,
    body: codeBody,
  },
  {
    method: 'POST',
    path: `${V1}/auth/invites/check`,
    id: 'checkInvite',
    tag: 'Sign-in',
    summary: 'Check an invite code',
    description: `Its expiry, the passkey name it suggests, and the name of the person whose passkey it adds. ${LIMITED}`,
    roles: PUBLIC,
    body: codeBody,
  },
  {
    method: 'POST',
    path: `${V1}/auth/login/options`,
    id: 'startLogin',
    tag: 'Sign-in',
    summary: 'Start a passkey sign-in',
    description: `The WebAuthn options for the browser, and the ceremony id to finish with. With \`confirm\`, the passkey confirms in the session that asks instead of starting another. That session must finish it, with a passkey of the same person. ${LIMITED}`,
    roles: PUBLIC,
    body: loginOptionsBody,
  },
  {
    method: 'POST',
    path: `${V1}/auth/login/verify`,
    id: 'finishLogin',
    tag: 'Sign-in',
    summary: 'Finish a passkey sign-in',
    description: `Sets the session cookie. With \`confirm\`, gives the caller's session a new cookie, with which it takes sensitive actions for ten minutes, and ends the old one. ${LIMITED}`,
    roles: PUBLIC,
    body: loginVerifyBody,
  },
  {
    method: 'POST',
    path: `${V1}/auth/logout`,
    id: 'logout',
    tag: 'Sign-in',
    summary: 'Sign out',
    description: 'Ends the session and clears its cookie.',
    roles: PUBLIC,
    body: 'none',
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/auth/register/options`,
    id: 'startRegistration',
    tag: 'Sign-in',
    summary: 'Start adding a passkey',
    description: `With the setup code for the first passkey, which is the owner's: \`person\` is an owner's id or name, or \`{ name, identities }\` to add the owner. With an invite code, for the invite's person. From a signed-in session, for \`person\` or the caller's own person. ${LIMITED}`,
    roles: PUBLIC,
    body: registerOptionsBody,
  },
  {
    method: 'POST',
    path: `${V1}/auth/register/verify`,
    id: 'finishRegistration',
    tag: 'Sign-in',
    summary: 'Finish adding a passkey',
    description: `Starts a web session, unless the passkey was added from one. ${LIMITED}`,
    roles: PUBLIC,
    body: ceremonyBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/auth/wizard`,
    id: 'updateSetupWizard',
    tag: 'Sign-in',
    summary: 'Save setup progress, finish or reopen the wizard',
    roles: ADMIN,
    body: wizardBody,
  },
  {
    method: 'POST',
    path: `${V1}/auth/setup-code`,
    id: 'createSetupCode',
    tag: 'Sign-in',
    summary: 'Create a fresh setup code',
    description: 'Only until setup is complete; then a 409.',
    roles: ADMIN,
    body: 'none',
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/auth/invites`,
    id: 'listInvites',
    tag: 'Sign-in',
    summary: 'List open invites',
    roles: ADMIN,
  },
  {
    method: 'POST',
    path: `${V1}/auth/invites`,
    id: 'createInvite',
    tag: 'Sign-in',
    summary: 'Create an invite',
    description:
      'A link that adds one passkey for `person`, with its code in `url` and the `idHash` that revokes it: a person by id or name, or `{ name, roles }` to add them (a `member` unless `roles` says otherwise). Their roles decide what the passkey may do: an owner is an admin, anyone else reads and takes only the actions their permissions give. Used, a link that somebody else made for a person removes the Git accounts they connected. Also a dashboard person who manages every project, only to add a new person as `observer` or `member`.',
    roles: ADMIN,
    body: inviteBody,
    status: 201,
  },
  {
    method: 'DELETE',
    path: `${V1}/auth/invites/:id`,
    id: 'revokeInvite',
    tag: 'Sign-in',
    summary: 'Revoke an invite',
    roles: ADMIN,
    params: inviteParams,
  },
  {
    method: 'GET',
    path: `${V1}/auth/passkeys`,
    id: 'listPasskeys',
    tag: 'Sign-in',
    summary: 'List passkeys',
    description: 'Each with the `person` it belongs to.',
    roles: ADMIN,
  },
  {
    method: 'PATCH',
    path: `${V1}/auth/passkeys/:id`,
    id: 'updatePasskey',
    tag: 'Sign-in',
    summary: 'Rename or move a passkey',
    description:
      'A new `label`, or `person` by id or name to give it to, which removes the Git accounts they connected.',
    roles: ADMIN,
    params: passkeyParams,
    body: passkeyUpdateBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/auth/passkeys/:id`,
    id: 'removePasskey',
    tag: 'Sign-in',
    summary: 'Remove a passkey',
    description:
      'Ends its sessions, and withdraws the open links its person made for themselves. A passkey session cannot remove the last passkey (409).',
    roles: ADMIN,
    params: passkeyParams,
    status: 204,
  },
  {
    method: 'GET',
    path: `${V1}/auth/sessions`,
    id: 'listSessions',
    tag: 'Sign-in',
    summary: 'List web sessions',
    roles: ADMIN,
  },
  {
    method: 'DELETE',
    path: `${V1}/auth/sessions/:id`,
    id: 'revokeSession',
    tag: 'Sign-in',
    summary: 'Revoke a web session',
    roles: ADMIN,
    params: sessionParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/auth/sessions/revoke-all`,
    id: 'revokeAllSessions',
    tag: 'Sign-in',
    summary: 'Revoke every web session',
    description: "The caller's own included.",
    roles: ADMIN,
    body: 'none',
  },
];

/** @type {Operation[]} */
export const ACCESS_OPERATIONS = [...SECURITY, ...SIGN_IN];
