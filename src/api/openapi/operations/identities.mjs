import {
  identityBody,
  identityParams,
  linkCodeBody,
} from '#api/routes/people.mjs';
import { idParams } from '#api/validation.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * The chat accounts of people.
 *
 * @type {Operation[]}
 */
export const IDENTITY_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/people/:id/identities`,
    id: 'linkIdentity',
    noToken: true,
    tag: 'People',
    summary: 'Link a chat identity to a person',
    description:
      'The unix socket only, for the CLI on the server: a session or a token is refused, an owner’s too. A chat account acts as its person, so from anywhere else they link it with a link code. Refused for somebody with a passkey, who links their own.',
    roles: ADMIN,
    socketOnly: true,
    params: idParams,
    body: identityBody,
    status: 201,
  },
  {
    method: 'DELETE',
    path: `${V1}/people/:id/identities/:platform/:platformId`,
    id: 'unlinkIdentity',
    noToken: true,
    tag: 'People',
    summary: 'Unlink a chat identity by person ID',
    description:
      'For an owner on the dashboard or the CLI on the server: no token removes a chat account.',
    roles: ADMIN,
    ownerOnly: true,
    params: identityParams,
  },
  {
    method: 'POST',
    path: `${V1}/people/:id/link-code`,
    id: 'createLinkCode',
    noToken: true,
    tag: 'People',
    summary: 'Create a link code',
    description:
      'A code the person sends from chat to link that identity to them. Anybody signed in to the dashboard makes their own. An owner makes one only for somebody with no passkey, and no token makes one.',
    roles: ADMIN,
    own: true,
    params: idParams,
    body: linkCodeBody,
    status: 201,
  },
];
