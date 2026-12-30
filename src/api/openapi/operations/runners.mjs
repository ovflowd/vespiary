import { acceptance } from '#integrations/terms.mjs';
import { slotBody, slotQuery } from '#runners/codex/routes.mjs';
import {
  actionBody,
  actionParams,
  logsQuery,
  poolParams,
  removeQuery,
  secretBody,
  updateQuery,
} from '#runners/routes.mjs';
import { addPoolSchema, updatePoolSchema } from '#services/runner-schemas.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const POOL = `${V1}/runners/:pool`;

const CODEX =
  'Codex pools only, on the node that runs the pool. Codex runners are experimental and off unless `runners.codex.enabled` is on.';

/** @type {Operation[]} */
export const RUNNER_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/runners`,
    id: 'listRunnerPools',
    tag: 'Runners',
    summary: 'List runner pools',
    description:
      'With their slots, warnings, whether each is on the node that answers (`local`), and the kinds.',
    roles: ADMIN,
    person: 'may `operate` in every project',
  },
  {
    method: 'POST',
    path: `${V1}/runners`,
    id: 'addRunnerPool',
    tag: 'Runners',
    summary: 'Add a runner pool',
    description:
      'Stopped until it is started. A Codex pool takes no secret, since each instance signs in on its own, and answers 409 while Codex runners are off.',
    roles: ADMIN,
    ownerOnly: true,
    body: addPoolSchema.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/runners/doctor`,
    id: 'getRunnerDoctor',
    tag: 'Runners',
    summary: "Check this node's runner setup",
    description: 'Its install, units, secret and health.',
    roles: ADMIN,
    person: 'may `operate` in every project',
  },
  {
    method: 'GET',
    path: POOL,
    id: 'getRunnerPool',
    tag: 'Runners',
    summary: 'Read a runner pool',
    description: 'A GitHub Actions pool also has its last jobs.',
    roles: ADMIN,
    person: 'may `operate` in every project',
    params: poolParams,
  },
  {
    method: 'PATCH',
    path: POOL,
    id: 'updateRunnerPool',
    tag: 'Runners',
    summary: 'Change a runner pool',
    description:
      '`options` merge into the stored ones, and an option set to `null` takes its default again. Shrinking a Codex pool answers 409 without `force=true`. Moving a GitHub Actions pool to another `scope` or `group` answers 409 until the pool is stopped and none of its registrations is left.',
    roles: ADMIN,
    params: poolParams,
    query: updateQuery,
    body: updatePoolSchema,
  },
  {
    method: 'DELETE',
    path: POOL,
    id: 'removeRunnerPool',
    tag: 'Runners',
    summary: 'Remove a stopped runner pool',
    description:
      'A GitHub Actions pool once none of its registrations is left. `deleteSecret=true` deletes its environment secret too.',
    roles: ADMIN,
    params: poolParams,
    query: removeQuery,
    status: 204,
  },
  {
    method: 'PUT',
    path: `${POOL}/secret`,
    id: 'setRunnerSecret',
    tag: 'Runners',
    summary: "Replace a pool's environment secret",
    roles: ADMIN,
    params: poolParams,
    body: secretBody,
  },
  {
    method: 'POST',
    path: `${POOL}/:action`,
    id: 'actOnRunnerPool',
    tag: 'Runners',
    summary: 'Start, stop, restart or drain a pool or one slot',
    description:
      'An action that ends live work answers 409 without `force`. A slot runs one session and is never restarted: drain or stop it.',
    roles: ADMIN,
    person: 'may `operate` in every project',
    params: actionParams,
    body: actionBody,
    status: 202,
  },
  {
    method: 'GET',
    path: `${POOL}/logs`,
    id: 'getRunnerLogs',
    tag: 'Runners',
    summary: "Read the end of a pool's log",
    description:
      "On the pool's node, which another node answers with a 409. A GitHub Actions pool has a log per slot and needs `slot`.",
    roles: ADMIN,
    person: 'may `operate` in every project',
    params: poolParams,
    query: logsQuery,
  },
  {
    method: 'POST',
    path: `${POOL}/pair`,
    id: 'pairCodexRunner',
    tag: 'Runners',
    summary: 'Pair a Codex instance',
    description: `A pairing code, shown once and never cached. ${CODEX}`,
    roles: ADMIN,
    params: poolParams,
    body: slotBody,
    experimental: true,
  },
  {
    method: 'POST',
    path: `${POOL}/login`,
    id: 'startCodexRunnerLogin',
    tag: 'Runners',
    summary: "Start a Codex instance's device-code sign-in",
    description: CODEX,
    roles: ADMIN,
    params: poolParams,
    body: slotBody,
    experimental: true,
  },
  {
    method: 'GET',
    path: `${POOL}/login`,
    id: 'getCodexRunnerLogin',
    tag: 'Runners',
    summary: "Read where a Codex instance's sign-in is",
    description: CODEX,
    roles: ADMIN,
    params: poolParams,
    query: slotQuery,
    experimental: true,
  },
];
