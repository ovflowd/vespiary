import { idParams } from '#api/validation.mjs';
import { acceptance } from '#integrations/terms.mjs';
import { browserFinish, browserStart } from '#src/githosts/browser-oauth.mjs';
import { hostInput } from '#src/githosts/connection.mjs';
import { planBody, updatePermissionsBody } from '#src/githosts/routes.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/** @type {Operation[]} */
export const GIT_HOST_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/git/hosts/oauth`,
    id: 'startGiteaOAuth',
    tag: 'Git',
    summary: 'Start Gitea browser authorization',
    roles: ADMIN,
    ownerOnly: true,
    body: browserStart.safeExtend(acceptance.shape),
  },
  {
    method: 'POST',
    path: `${V1}/git/hosts/oauth/finish`,
    id: 'finishGiteaOAuth',
    tag: 'Git',
    summary: 'Complete Gitea browser authorization',
    roles: ADMIN,
    body: browserFinish,
  },
  {
    method: 'POST',
    path: `${V1}/git/hosts/discover`,
    id: 'discoverGitHost',
    tag: 'Git',
    summary: 'Check a git host before sign-in',
    roles: ADMIN,
    body: hostInput,
  },
  {
    method: 'POST',
    path: `${V1}/git/hosts/permissions`,
    id: 'planGitHostPermissions',
    tag: 'Git',
    summary: 'Prepare git host permissions',
    roles: ADMIN,
    body: planBody,
  },
  {
    method: 'POST',
    path: `${V1}/git/accounts/:id/verify-grants`,
    id: 'verifyGitHostGrants',
    tag: 'Git',
    summary: 'Refresh git host grants',
    roles: ADMIN,
    params: idParams,
    body: 'none',
  },
  {
    method: 'PATCH',
    path: `${V1}/git/accounts/:id/permissions`,
    id: 'replaceGitHostToken',
    tag: 'Git',
    summary: 'Replace a credential or change GitHub CI write',
    description:
      'Credential replacement and CI-write opt-in require a recent passkey in browser sessions. Opt-out takes effect immediately.',
    roles: ADMIN,
    params: idParams,
    body: updatePermissionsBody,
  },
];
