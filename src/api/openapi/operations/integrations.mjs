import {
  integrationIdParams,
  listQuery,
  removeQuery,
} from '#integrations/routes.mjs';
import { acceptance, challengeBody } from '#integrations/terms.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const INTEGRATIONS = `${V1}/integrations`;

const NAMED =
  "`id` is `<group>:<id>`, `<group>:<name>` or `<group>:<kind>/<name>`. A name that fits several is a 409 whose `details` are `{ code: 'INTEGRATION_AMBIGUOUS', ids }`, never a guess.";

/** @type {Operation[]} */
export const INTEGRATION_OPERATIONS = [
  {
    method: 'POST',
    path: `${INTEGRATIONS}/terms/challenge`,
    id: 'challengeIntegrationTerms',
    tag: 'Integrations',
    summary: 'Request a single-use terms challenge',
    description:
      'Returns challengeId, kind, termsVersion and expiresAt (epoch milliseconds). For software installs, acknowledgedVersion identifies an existing owner review when available. Submit challengeId with the reviewed version and accepted=true from the same session within ten minutes. Reuse returns 409.',
    roles: ADMIN,
    ownerOnly: true,
    body: challengeBody,
  },
  {
    method: 'POST',
    path: `${INTEGRATIONS}/terms/install`,
    id: 'acceptInstallTerms',
    tag: 'Integrations',
    summary: 'Accept terms for a standalone installation',
    description:
      'Records the owner’s acknowledgement before installing local software.',
    roles: ADMIN,
    ownerOnly: true,
    body: challengeBody.extend(acceptance.shape),
  },
  {
    method: 'POST',
    path: `${INTEGRATIONS}/:id/terms`,
    id: 'acceptIntegrationTerms',
    tag: 'Integrations',
    summary: 'Accept current integration terms',
    description:
      'An owner acknowledges the current terms for an existing integration. Runner pools also accept `runner:<id>`. Standalone install notices use `install:<kind>`. Bearer tokens cannot accept.',
    roles: ADMIN,
    params: integrationIdParams,
    ownerOnly: true,
    body: acceptance,
  },
  {
    method: 'GET',
    path: INTEGRATIONS,
    id: 'listIntegrations',
    tag: 'Integrations',
    summary: 'List every integration',
    description:
      "Provider accounts and the local model runtimes in use (`agent`), Git accounts (`git`), file remotes (`file`), runner pools (`ci`) and chat channels (`chat`), each as `{ id, ref, group, kind, name, status, detail, usedBy, users, checkedAt, signIn, removable, acceptance }`. A current receipt includes the person, time in milliseconds, kind and terms version. Admins also receive `personId` for personal acknowledgements. Missing and superseded receipts appear as null. `status` is `ok`, `failing`, `needs_pairing` (a WhatsApp channel with no phone linked yet), `needs_setup` (a step left to do: an SSH remote's host key to pin, a connected channel's group to pick, a runner pool's slots to install), `untested` or `disabled`. Runner pools, and runner pools among `users`, are listed to admins only; `usedBy` still counts them.",
    roles: READ,
    projects: 'whole',
    query: listQuery,
  },
  {
    method: 'GET',
    path: `${INTEGRATIONS}/kinds`,
    id: 'listIntegrationKinds',
    tag: 'Integrations',
    summary: 'List the kinds of integration',
    description:
      'Every kind, with its group, creation command and current terms metadata (name, links, notes and version).',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${INTEGRATIONS}/:id`,
    id: 'getIntegration',
    tag: 'Integrations',
    summary: 'Read an integration',
    description: `${NAMED} A runner pool is a 404 to anyone but an admin.`,
    roles: READ,
    projects: 'whole',
    params: integrationIdParams,
  },
  {
    method: 'POST',
    path: `${INTEGRATIONS}/:id/test`,
    id: 'testIntegration',
    tag: 'Integrations',
    summary: 'Test an integration',
    description: `Runs its group's own test and keeps the outcome: \`{ ok, detail, at, integration }\`. A kept outcome stops counting once what it checked changes. A chat channel's test on a node that does not lead the cluster is a 503 and is not kept. ${NAMED}`,
    roles: ADMIN,
    params: integrationIdParams,
    body: 'none',
  },
  {
    method: 'DELETE',
    path: `${INTEGRATIONS}/:id`,
    id: 'removeIntegration',
    tag: 'Integrations',
    summary: 'Remove an integration',
    description: `Removes it through its group's own service and answers \`{ id, detached }\`, audited under the group's own action (\`account.delete\`, \`git.account.delete\`, ...). While something uses it, a 409 whose \`details\` are \`{ code: 'INTEGRATION_IN_USE', users }\`; \`force\` detaches first the users that can be detached. A project that only falls back to a Git account as its host's default is among \`users\` with \`fallback: true\` and never stops the removal. A local model runtime (\`removable: false\`) is a 400. ${NAMED}`,
    roles: ADMIN,
    params: integrationIdParams,
    query: removeQuery,
  },
];
