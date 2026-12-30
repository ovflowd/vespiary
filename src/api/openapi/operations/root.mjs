import { approvalNoticeParams } from '#api/routes/approvals.mjs';
import { idParams } from '#api/validation.mjs';

import { DOCUMENT_PATH, REDOC_PATH, REFERENCE_PATH } from '../constants.mjs';
import { PUBLIC, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * A route outside the reference.
 *
 * @param {Operation['method']} method - Its method
 * @param {string} path - Its path
 * @param {string} summary - What it serves
 * @param {Operation['roles']} roles - Who may call it
 * @returns {Operation} The operation
 */
export const hidden = (method, path, summary, roles) => ({
  method,
  path,
  id: `hidden:${method} ${path}`,
  tag: 'Health',
  summary,
  roles,
  ...(method === 'POST' ? { body: /** @type {const} */ ('none') } : {}),
  hidden: true,
});

/** @type {Operation[]} */
export const ROOT_OPERATIONS = [
  {
    method: 'GET',
    path: '/healthz',
    id: 'getHealth',
    tag: 'Health',
    summary: 'Check that the daemon is alive',
    description: 'Answers `{ "ok": true }` as long as it serves requests.',
    roles: PUBLIC,
  },
  {
    method: 'GET',
    path: '/readyz',
    id: 'getReadiness',
    tag: 'Health',
    summary: 'Check that the daemon is ready',
    description:
      'Answers `{ "ok": true, "leader": <bool> }` once the store answers, and 503 with `{ "ok": false, "error": "E_UNAVAILABLE" }` until then. The daemon\'s log has the cause; the answer never does.',
    roles: PUBLIC,
    status: [200, 503],
  },
  {
    method: 'GET',
    path: '/metrics',
    id: 'getMetrics',
    tag: 'Health',
    summary: 'Read the Prometheus metrics',
    description:
      'Needs a read token, except over the unix socket or straight from loopback: no `listen.trustProxy`, no public address in `instance.publicUrl` or `dashboard.origins`, no forwarding header and a loopback `Host`. Any process on the host, agents included, can read it then. It holds counts and resource use, no secrets. Where it is open without a token, a person limited to some projects reads it too.',
    roles: READ,
    projects: 'whole',
    loopback: true,
    produces: 'prometheus',
  },
  {
    ...hidden(
      'GET',
      '/approvals/:ref',
      'Open an approval in the dashboard',
      PUBLIC
    ),
    params: approvalNoticeParams,
    status: 302,
    errors: [400],
  },
  {
    ...hidden('GET', '/jobs/:id', 'Open a job in the dashboard', PUBLIC),
    params: idParams,
    status: 302,
    errors: [400],
  },
  hidden('GET', '/alerts', 'Open the alerts in the dashboard', PUBLIC),
  hidden('GET', '/requests', 'Open the requests in the dashboard', PUBLIC),
  {
    ...hidden(
      'GET',
      '/requests/:id',
      'Open a request in the dashboard',
      PUBLIC
    ),
    params: idParams,
    status: 302,
    errors: [400],
  },
  hidden('GET', '/', 'The dashboard', PUBLIC),
  hidden('GET', '/integrations/git', 'Git host browser OAuth callback', PUBLIC),
  hidden(
    'GET',
    '/assets/:digest/*',
    "The dashboard's files under the installed build's name",
    PUBLIC
  ),
  hidden('GET', '/push/*', 'Notification worker, manifest and icons', PUBLIC),
  hidden('GET', '/ui/*', "The dashboard's modules and styles", PUBLIC),
  hidden('GET', '/vendor/*', "The dashboard's browser packages", PUBLIC),
  hidden('GET', REFERENCE_PATH, 'This API reference', READ),
  hidden(
    'GET',
    `${REFERENCE_PATH}/reference.mjs`,
    "The reference's script",
    READ
  ),
  hidden('GET', DOCUMENT_PATH, 'This OpenAPI document', READ),
  hidden('GET', REDOC_PATH, 'Redoc, which renders the reference', READ),
];
