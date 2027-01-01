import { signInQrQuery } from '#core/qr.mjs';
import { cleanupRequest } from '#git/branches/cleanup.mjs';
import {
  accountBody,
  accountPatch,
  deviceBody,
  profileBody,
  profilePatch,
} from '#git/inputs.mjs';
import {
  idParams,
  mappingBody,
  projectParams,
  projectsAccountBody,
  tokenBody,
  tokenParams,
} from '#git/manage-inputs.mjs';
import { grantBody, releaseBody, signBody } from '#git/routes.mjs';
import { acceptance } from '#integrations/terms.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, AGENT, NODE, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const NO_SECRETS =
  'Never a secret: public keys, fingerprints, expiry and the last check.';

const DEVICE_OWNER = 'Only the token or session that started it reads it.';

/** @type {Operation[]} */
const ACCOUNTS = [
  {
    method: 'GET',
    path: `${V1}/git/accounts`,
    id: 'listGitAccounts',
    tag: 'Git',
    summary: 'List git accounts',
    projects: 'whole',
    description: `${NO_SECRETS} \`expiresAt\` is null for a sign-in that renews itself. \`jobTools\` belongs to a retired feature: jobs get no \`gh\` or \`glab\` login.`,
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/git/accounts`,
    id: 'addGitAccount',
    tag: 'Git',
    summary: 'Add a git account',
    description: 'With its `secret`, or `generate: true` for an SSH key.',
    roles: ADMIN,
    ownerOnly: true,
    body: accountBody.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/git/accounts/:id`,
    id: 'updateGitAccount',
    tag: 'Git',
    summary: 'Change a git account',
    roles: ADMIN,
    params: idParams,
    body: accountPatch,
  },
  {
    method: 'DELETE',
    path: `${V1}/git/accounts/:id`,
    id: 'removeGitAccount',
    tag: 'Git',
    summary: 'Remove a git account',
    description: 'Requires the account ID.',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/git/accounts/:id/test`,
    id: 'testGitAccount',
    tag: 'Git',
    summary: "Check a git account's credential",
    description:
      'Asks the host who the credential is, its scopes and expiry, and push access per repository.',
    roles: ADMIN,
    params: idParams,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/git/device`,
    id: 'startGitDevice',
    tag: 'Git',
    summary: 'Start a device sign-in',
    description: `Answers the code and the link to enter it at; a 400 when the host gives no HTTPS link on its own host and port. \`method: cli\` runs gh (GitHub) or glab (GitLab) on this node instead of an app's OAuth device flow, with no client id except on a self-managed GitLab that lacks glab's own OAuth application: its login stays in a directory of its own, and the account reads its token from there; a 503 when the CLI cannot start or shows no code. ${DEVICE_OWNER}`,
    roles: ADMIN,
    ownerOnly: true,
    body: deviceBody.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/git/device/:id/poll`,
    id: 'pollGitDevice',
    tag: 'Git',
    summary: 'Poll a device sign-in once',
    description: DEVICE_OWNER,
    roles: ADMIN,
    params: idParams,
    body: 'none',
  },
  {
    method: 'GET',
    path: `${V1}/git/device/:id/qr`,
    id: 'getGitDeviceQr',
    tag: 'Git',
    summary: "Draw a device sign-in's link as a QR code",
    description: `The link to enter the code at (\`url\`; the host's \`verification_uri_complete\`, which holds the code, when it gives one) and its QR code, as SVG in \`svg\` or, with \`format=terminal\`, as text in \`terminal\`. Drawn only for an https link on the account's own host and port, not a subdomain, that fits in a QR code; a 409 otherwise, and once the sign-in waits no more. Never cached. ${DEVICE_OWNER}`,
    roles: ADMIN,
    params: idParams,
    query: signInQrQuery,
  },
  {
    method: 'DELETE',
    path: `${V1}/git/device/:id`,
    id: 'cancelGitDevice',
    tag: 'Git',
    summary: 'Cancel a device sign-in',
    description: DEVICE_OWNER,
    roles: ADMIN,
    params: idParams,
  },
];

/** @type {Operation[]} */
const PROFILES = [
  {
    method: 'GET',
    path: `${V1}/git/profiles`,
    id: 'listGitProfiles',
    tag: 'Git',
    summary: 'List commit profiles',
    description: NO_SECRETS,
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/git/profiles`,
    id: 'addGitProfile',
    tag: 'Git',
    summary: 'Add a commit profile',
    description:
      'A commit identity, with a signing key from `generate: true` or `privateKey`.',
    roles: ADMIN,
    body: profileBody,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/git/profiles/:id`,
    id: 'updateGitProfile',
    tag: 'Git',
    summary: 'Change a commit profile',
    description:
      'Keeps the existing key unless signing changes or a replacement is requested. Switching to ssh or gpg generates a key unless privateKey is supplied. Pass expectedUpdatedAt from the profile to reject stale edits with 409. Set publicKey to null to use the node’s signer key.',
    roles: ADMIN,
    params: idParams,
    body: profilePatch,
  },
  {
    method: 'DELETE',
    path: `${V1}/git/profiles/:id`,
    id: 'removeGitProfile',
    tag: 'Git',
    summary: 'Remove a commit profile and its key',
    description: 'Requires the profile ID.',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/git/profiles/:id/check`,
    id: 'checkGitProfile',
    tag: 'Git',
    summary: "Check that the host lists a profile's key",
    description: 'Requires the profile ID.',
    roles: ADMIN,
    params: idParams,
    body: 'none',
  },
];

/** @type {Operation[]} */
export const GIT_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/git/cleanup`,
    id: 'cleanupGitBranches',
    tag: 'Git',
    summary: 'Preview, delete or restore landed job branches',
    roles: ADMIN,
    person: 'may `manage` in the project',
    body: cleanupRequest,
  },
  {
    method: 'GET',
    path: `${V1}/git`,
    id: 'getGit',
    tag: 'Git',
    summary: 'Read the git overview',
    description:
      'Accounts, profiles, and the account and profile each project resolves to (`mapping`, `host-default` or `default`). `jobTools` belongs to a retired feature: jobs get no `gh` or `glab` login.',
    roles: READ,
    projects: 'whole',
  },
  ...ACCOUNTS,
  ...PROFILES,
  {
    method: 'GET',
    path: `${V1}/git/mappings`,
    id: 'listGitMappings',
    tag: 'Git',
    summary: 'List the project mappings',
    description:
      "Each project's account and profile, its own tokens (`projectAccounts`, without the secret) and its GitHub Projects account. `tools` and `jobTools` belong to a retired feature: jobs get no `gh` or `glab` login.",
    roles: READ,
    projects: 'whole',
  },
  {
    method: 'PUT',
    path: `${V1}/git/mappings/:project`,
    id: 'setGitMapping',
    tag: 'Git',
    summary: "Set a project's account and profile",
    description:
      'Leave out `tools`: jobs no longer get a `gh` or `glab` login, and it is still refused for an account that could not have given them one.',
    roles: ADMIN,
    params: projectParams,
    body: mappingBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/git/mappings/:project`,
    id: 'removeGitMapping',
    tag: 'Git',
    summary: 'Put a project back on the defaults',
    description: 'Requires the project ID.',
    roles: ADMIN,
    params: projectParams,
    status: 204,
  },
  {
    method: 'PUT',
    path: `${V1}/git/mappings/:project/tokens/:use`,
    id: 'setProjectToken',
    tag: 'Git',
    summary: 'Store a token for one project',
    description:
      'For `git` the project clones and pushes with it, for `github-projects` its GitHub Projects are read with it. It replaces the project’s token of that use, is not offered anywhere else, is removed with the project and is tested at once. The token is never returned.',
    roles: ADMIN,
    ownerOnly: true,
    params: tokenParams,
    body: tokenBody.safeExtend(acceptance.shape),
  },
  {
    method: 'DELETE',
    path: `${V1}/git/mappings/:project/tokens/:use`,
    id: 'removeProjectToken',
    tag: 'Git',
    summary: "Remove a project's own token",
    description: 'The project goes back to the default.',
    roles: ADMIN,
    params: tokenParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/git/mappings/:project/tokens/:use/test`,
    id: 'testProjectToken',
    tag: 'Git',
    summary: "Test a project's own token",
    description:
      'Asks the host again what the stored token may do, and records the result on it.',
    roles: ADMIN,
    params: tokenParams,
    body: 'none',
  },
  {
    method: 'PUT',
    path: `${V1}/git/mappings/:project/projects-account`,
    id: 'setGitProjectsAccount',
    tag: 'Git',
    summary: "Set a project's GitHub Projects account",
    description:
      "A GitHub account that is shared or the project's own; `null` for the account the project uses. `projectsNote` says what the account's last test shows it lacks. Nothing reads GitHub Projects yet.",
    roles: ADMIN,
    ownerOnly: true,
    params: projectParams,
    body: projectsAccountBody,
  },
  {
    method: 'GET',
    path: `${V1}/git/doctor`,
    id: 'getGitDoctor',
    tag: 'Git',
    summary: 'Read the git checks',
    description: 'The git checks `vespiary doctor` shows, from stored results.',
    roles: READ,
  },
  {
    method: 'POST',
    path: `${V1}/git/sign`,
    id: 'signGit',
    tag: 'Git',
    summary: 'Sign a commit or tag for a job',
    description:
      "With the key of the job's profile; `data` is the base64 payload git hands its signer. Only for a job on a satellite: elsewhere Vespiary signs a job's final commits itself and refuses. For a merge queue candidate that this node's signer signs, `leaseToken` proves the job's lease and `data` must be the commit the queue prepared.",
    roles: AGENT,
    body: signBody,
  },
  {
    method: 'POST',
    path: `${V1}/cluster/git/grant`,
    id: 'grantGit',
    tag: 'Cluster',
    summary: "Get a satellite job's git grant",
    description:
      'For a trusted satellite daemon holding the job lease. The publications purpose returns only recent confirmed base updates for a writable job. GitHub App credentials are short-lived and repository-scoped. Other methods may return a long-lived transport credential, including managed PATs and OAuth access tokens.',
    roles: NODE,
    body: grantBody,
  },
  {
    method: 'POST',
    path: `${V1}/cluster/git/release`,
    id: 'releaseGit',
    tag: 'Cluster',
    summary: "Revoke the tokens minted for a satellite's job",
    roles: NODE,
    body: releaseBody,
  },
];
