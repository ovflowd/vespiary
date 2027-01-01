import { idParams } from '#api/validation.mjs';
import { signInQrQuery } from '#core/qr.mjs';
import {
  connectBody,
  nameDefaultBody,
  renewBody,
  signInBody,
} from '#git/personal.mjs';
import { linkBody, linkFinishBody } from '#git/routes-links.mjs';
import { acceptance } from '#integrations/terms.mjs';
import { nameInput } from '#services/git-personal.mjs';

import { V1 } from '../constants.mjs';
import { READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const PATH = `${V1}/auth/profile/git`;

const HOSTS =
  'The host is one of `hosts`: GitHub, GitLab or one Vespiary itself has an account for. Its type and API address come from there.';

/**
 * A person's own Git accounts and names. All of it answers their dashboard
 * session only, whatever their role.
 *
 * @type {Operation[]}
 */
export const OWN_GIT_OPERATIONS = /** @type {const} */ ([
  {
    method: 'GET',
    path: PATH,
    id: 'getOwnGit',
    summary: 'Read your own Git accounts and names',
    description:
      'Never a secret. `accounts` with the addresses their hosts confirmed, `profiles` with the name and address you commit as (`onlyOn` is the only host an address counts on, null for everywhere), the `hosts` you can connect to, and `shared`: whether anybody else can start work here.',
  },
  {
    method: 'POST',
    path: `${PATH}/accounts`,
    id: 'connectOwnGitAccount',
    summary: 'Connect a Git account of your own',
    description: `With its \`token\`, which the host is asked about before anything is stored, or for \`ssh\` a \`privateKey\`; without one Vespiary makes a key. ${HOSTS} Answers what \`GET\` does, with the \`id\` of the account.`,
    body: connectBody.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${PATH}/accounts/:id`,
    id: 'changeOwnGitAccount',
    summary: 'Renew a token, or make an account your default',
    description:
      'Either a new `token` of the same user, or `default: true` to use this account on its host.',
    params: idParams,
    body: renewBody,
  },
  {
    method: 'DELETE',
    path: `${PATH}/accounts/:id`,
    id: 'removeOwnGitAccount',
    summary: 'Remove a Git account of your own',
    description:
      'With its credential, and the names that no other account of yours confirms for the same place.',
    params: idParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${PATH}/accounts/:id/test`,
    id: 'testOwnGitAccount',
    summary: 'Ask the host about a Git account of your own',
    params: idParams,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${PATH}/device`,
    id: 'startOwnGitSignIn',
    summary: 'Sign in to a Git account of your own with a code',
    description: `With \`gh\` or \`glab\` on this node. The \`label\` of an account signs that one in again. A new sign-in ends the one you left waiting. ${HOSTS}`,
    body: signInBody.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'POST',
    path: `${PATH}/device/:id/poll`,
    id: 'pollOwnGitSignIn',
    summary: 'Poll your sign-in once',
    params: idParams,
    body: 'none',
  },
  {
    method: 'GET',
    path: `${PATH}/device/:id/qr`,
    id: 'getOwnGitSignInQr',
    summary: "Draw your sign-in's link as a QR code",
    params: idParams,
    query: signInQrQuery,
  },
  {
    method: 'DELETE',
    path: `${PATH}/device/:id`,
    id: 'cancelOwnGitSignIn',
    summary: 'Cancel your sign-in',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${PATH}/profiles`,
    id: 'addOwnGitName',
    summary: 'Add a name you commit as',
    description:
      'With an `email` the host of that `account` confirmed as yours. A plain Git host cannot be asked, so there any address will do, and it counts there only. An address of somebody else here is refused.',
    body: nameInput,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${PATH}/profiles/:id`,
    id: 'preferOwnGitName',
    summary: 'Make a name the one you commit as',
    params: idParams,
    body: nameDefaultBody,
  },
  {
    method: 'DELETE',
    path: `${PATH}/profiles/:id`,
    id: 'removeOwnGitName',
    summary: 'Remove a name you commit as',
    params: idParams,
    status: 204,
  },
  {
    method: 'GET',
    path: `${PATH}/links`,
    id: 'getOwnGitLinks',
    summary: 'Read the Git accounts you linked',
    description:
      '`links` with the host and your login there, and the `hosts` you can link on: `via` is `code` for a sign-in with a code, `redirect` for one the browser goes to the host for.',
  },
  {
    method: 'POST',
    path: `${PATH}/links`,
    id: 'linkOwnGitAccount',
    noToken: true,
    summary: 'Sign in at a host to link your account there',
    description:
      'Proves which account is yours and keeps no credential. A `code` host answers the sign-in to follow with the `device` routes; once done, its `accountId` is the link and `login` the account. Its code ends after 5 minutes. A `redirect` host answers the `url` to open.',
    body: linkBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${PATH}/links/finish`,
    id: 'finishOwnGitLink',
    noToken: true,
    summary: 'Finish the sign-in a host sent you back from',
    description:
      'With the `code` and `state` of the address it sent you to. Answers your links, with the new one named in `linked`.',
    body: linkFinishBody,
    status: 201,
  },
  {
    method: 'DELETE',
    path: `${PATH}/links/:id`,
    id: 'unlinkOwnGitAccount',
    noToken: true,
    summary: 'Remove a Git account you linked',
    params: idParams,
    status: 204,
  },
]).map(operation => ({
  ...operation,
  tag: 'Sign-in',
  roles: READ,
  sessionOnly: true,
}));
