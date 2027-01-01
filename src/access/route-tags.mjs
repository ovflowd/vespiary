import {
  ACTING,
  ACTIVITY,
  DECIDE,
  MERGE,
  QUEUE_RUN,
  RUNNERS,
  tag,
  WORK_READS,
} from './tags.mjs';

/** @import { Tag } from './tags.mjs' */

/**
 * Which switches of a narrowed token open each route. A route without an entry
 * here or in `OPEN_ROUTES` is closed to such a token.
 */

const V1 = '/api/v1';

const ROUTE_ENTRIES = [
  tag('jobs:read', '', [
    'GET /jobs',
    'GET /jobs/:id',
    'GET /jobs/:id/output',
    'GET /jobs/:id/log',
    'GET /jobs/:id/setup',
    'GET /jobs/:id/result',
    'GET /jobs/:id/usage',
    'GET /jobs/:id/samples',
    'GET /jobs/:id/changes',
    'GET /jobs/:id/diff',
    'GET /jobs/:id/comments',
    'GET /review/metrics',
  ]),
  tag('jobs:read', 'cleanup:write', ['GET /followups', 'GET /followups/:id']),
  tag('queue:read', '', ['GET /queue']),
  tag('requests:read', 'requests:write jobs:write', [
    'GET /requests',
    'GET /requests/:id',
    'GET /tasks',
    'GET /tasks/planned',
    'GET /tasks/planned/:id',
    'GET /tasks/boards',
    'GET /tasks/boards/:id',
    'GET /tasks/boards/:id/tasks',
    'GET /tasks/goals',
    'GET /tasks/goals/:id',
  ]),
  tag(
    'approvals:read',
    `approvals:write landings:write cleanup:write ${DECIDE}`,
    ['GET /approvals', 'GET /approvals/:ref']
  ),
  tag(MERGE, 'approvals:write landings:write', ['GET /merge-queue']),
  tag('machines:read', '', [
    'GET /nodes',
    'GET /nodes/:id',
    'GET /nodes/:id/samples',
    'GET /nodes/:id/limits',
    'GET /nodes/:id/live',
    'GET /capacity',
    'GET /cluster/status',
    'GET /cluster/info',
    'GET /executor',
    'GET /janitor/report',
    'GET /orchestrator/status',
    'GET /orchestrator/doctor',
    'GET /orchestrators',
    'GET /orchestrators/:id/status',
    'GET /orchestrators/:id/doctor',
  ]),
  tag(RUNNERS, '', [
    'GET /runners',
    'GET /runners/:pool',
    'GET /runners/:pool/logs',
    'GET /runners/doctor',
  ]),
  tag('projects:read', '', [
    'GET /projects',
    'GET /projects/:id',
    'GET /projects/:id/check-steps',
    'GET /projects/:id/checks',
    'GET /projects/:id/snapshot',
    'GET /git',
    'GET /git/doctor',
    'GET /git/accounts',
    'GET /git/mappings',
    'GET /git/profiles',
    'GET /sources/remotes',
    'GET /sources/remotes/:id',
    'GET /sources/writes',
    'GET /sources/writes/:id/diff',
    'GET /sources/writes/:id/files',
  ]),
  tag('settings:read', '', [
    'GET /settings',
    'GET /settings/schema',
    'GET /settings/:section',
    'GET /accounts',
    'GET /accounts/:id',
    'GET /accounts/:id/login',
    'GET /providers',
    'GET /providers/:id',
    'GET /providers/:id/models',
    'GET /providers/:id/acp',
    'GET /models',
    'GET /models/catalogue',
    'GET /login-tools',
    'GET /integrations',
    'GET /integrations/:id',
    'GET /integrations/kinds',
    'GET /messaging/channels',
    'GET /messaging/channels/:id',
    'GET /messaging/channels/:id/status',
    'GET /messaging/platforms',
    'GET /updates',
    'GET /updates/releases/:component',
    'GET /security/gate',
    'GET /security/signer',
    'POST /security/gate/check',
  ]),
  tag('people:read', '', ['GET /people', 'GET /people/:id', 'GET /groups']),
  tag(ACTIVITY, '', [
    'GET /status',
    'GET /usage',
    'GET /usage/limits',
    'GET /references/resolve',
    'GET /references/search',
    'GET /metrics/overview',
  ]),
  tag(ACTIVITY, ACTING, [
    'GET /events',
    'GET /events/recent',
    'GET /notifications',
    'POST /notifications',
  ]),
  tag(ACTIVITY, [...ACTING, 'audit:read'], ['GET /logs']),
  // Text and series that cannot be cut by switch.
  tag(
    ACTIVITY,
    '',
    ['GET /board', 'GET /messaging/brief', 'GET ~/metrics'],
    WORK_READS
  ),
  tag('memory:read', '', ['POST /memories']),
  tag('audit:read', '', [
    'GET /audit',
    'GET /audit/stream',
    'GET /security/gate/audit',
  ]),
  tag('jobs:write', '', [
    'POST /jobs/:id/push',
    'POST /jobs/:id/review-loop',
    'POST /jobs/:id/stop-autopilot',
    'POST /jobs/:id/stack',
    'POST /review/loops/dismiss',
    'POST /followups/job',
    'POST /followups/:id/dismiss',
    'POST /projects/:id/ci/refresh',
    'POST /projects/:id/ci/leave',
    'POST /projects/:id/pull',
    'POST /tasks/planned/:id/move',
    'GET /tasks/planned/:id/issue',
    'POST /tasks/planned/:id/issue',
    'GET /tasks/planned/:id/jobs',
    'POST /tasks/planned/:id/jobs',
    'DELETE /tasks/planned/:id/jobs/:jobId',
  ]),
  tag(
    'jobs:write',
    'approvals:write landings:write projects:write server-approvals:write',
    ['POST /approvals/:ref/choose']
  ),
  tag('jobs:write', 'queue:write', [
    'GET /tasks/planned/:id/start',
    'POST /tasks/planned/:id/start',
    'GET /tasks/goals/:id/start',
    'POST /tasks/goals/:id/start',
    'POST /tasks/goals/:id/pause',
  ]),
  tag('queue:write', '', [
    'POST /queue',
    'POST /jobs/:id/run-again',
    'POST /jobs/:id/rerun',
    'POST /jobs/:id/model',
    'PATCH /jobs/:id/model',
    'POST /projects/:id/ci/fix',
  ]),
  tag(QUEUE_RUN, '', [
    'POST /jobs/:id/cancel',
    'POST /jobs/:id/move',
    'POST /jobs/:id/priority',
    'POST /jobs/:id/park',
    'POST /jobs/:id/resume',
    'POST /jobs/:id/retry',
  ]),
  tag('requests:write', 'jobs:write', [
    'POST /requests',
    'POST /jobs/:id/comments',
    'POST /tasks/planned',
    'PATCH /tasks/planned/:id',
    'GET /tasks/planned/issues',
    'POST /tasks/planned/issues',
    'POST /tasks/boards',
    'PATCH /tasks/boards/:id',
    'DELETE /tasks/boards/:id',
    'POST /tasks/boards/:id/tasks',
    'DELETE /tasks/boards/:id/tasks/:taskId',
    'POST /tasks/boards/:id/tasks/:taskId/move',
    'GET /tasks/boards/:id/candidates',
    'POST /tasks/goals',
    'PATCH /tasks/goals/:id',
    'DELETE /tasks/goals/:id',
  ]),
  tag('approvals:write', `${DECIDE} landings:write`, [
    'POST /approvals/:ref/approve',
  ]),
  tag('approvals:write', DECIDE, ['POST /approvals/:ref/deny']),
  tag(
    'approvals:write jobs:write',
    'projects:write server-approvals:write landings:write',
    ['POST /approvals/:ref/dismiss']
  ),
  tag(
    'approvals:write jobs:write',
    'projects:write cleanup:write server-approvals:write landings:write',
    ['POST /approvals/bulk-decide']
  ),
  tag('machines:write', '', [
    'POST /queue/clear',
    'POST /jobs/:id/node',
    'POST /nodes/:id/drain',
    'POST /nodes/:id/undrain',
    'POST /capacity/reset',
    'POST /alerts/dismiss',
    'POST /janitor/run',
    'POST /orchestrator/start',
    'POST /orchestrator/stop',
    'POST /orchestrator/restart',
    'POST /orchestrator/nudge',
    'POST /orchestrators/:id/start',
    'POST /orchestrators/:id/stop',
    'POST /orchestrators/:id/restart',
    'POST /orchestrators/:id/nudge',
  ]),
  tag('runners:write', '', ['POST /runners/:pool/:action']),
  tag(
    'jobs:write machines:write projects:write',
    'approvals:write landings:write',
    ['POST /merge-queue']
  ),
  tag('projects:write', '', [
    'POST /projects',
    'PATCH /projects/:id',
    'PUT /projects/:id/check-steps',
    'POST /projects/:id/check-steps/answer',
    'PUT /projects/:id/orchestrator-approval',
    'GET /projects/:id/members',
    'POST /git/cleanup',
  ]),
  tag('settings:write', '', [
    'PATCH /settings',
    'PATCH /settings/:section',
    'PUT /settings/:section',
  ]),
  tag('cleanup:write', '', [
    'DELETE /jobs/:id',
    'POST /jobs/delete',
    'POST /approvals/:ref/cancel',
    'POST /requests/:id/reply',
    'POST /requests/:id/close',
    'POST /requests/:id/reopen',
    'POST /requests/close-obsolete',
    'POST /followups/clean-up',
    'POST /followups/:id/export',
  ]),
  tag('delete:write', 'projects:write', ['DELETE /projects/:id']),
];

/** @type {ReadonlyMap<string, Tag>} */
export const ROUTE_TAGS = new Map(
  ROUTE_ENTRIES.flatMap(entry =>
    entry.names.map(route => {
      const [method = '', path = ''] = route.split(' ');
      const url = path.startsWith('~') ? path.slice(1) : V1 + path;

      return /** @type {const} */ ([`${method} ${url}`, entry.tag]);
    })
  )
);

/**
 * What a narrowed token reaches with no switch: who it is, the probes, the
 * reference, the MCP transport (each tool is checked on its own), and what
 * anybody reaches without signing in.
 */
export const OPEN_ROUTES = new Set([
  'GET /api/v1/auth/state',
  'GET /api/v1/auth/profile',
  'GET /healthz',
  'GET /readyz',
  'GET /api/docs',
  'GET /api/docs/openapi.json',
  'GET /api/docs/redoc.standalone.js',
  'GET /api/docs/reference.mjs',
  'GET /mcp',
  'POST /mcp',
  'DELETE /mcp',
  // Refuses tokens itself.
  'POST /api/v1/integrations/terms/challenge',
  'POST /api/v1/auth/setup/check',
  'POST /api/v1/auth/invites/check',
  'POST /api/v1/auth/login/options',
  'POST /api/v1/auth/login/verify',
  'POST /api/v1/auth/logout',
  'GET /',
  'GET /alerts',
  'GET /approvals/:ref',
  'GET /assets/:digest/*',
  'GET /integrations/git',
  'GET /jobs/:id',
  'GET /push/*',
  'GET /requests',
  'GET /requests/:id',
  'GET /ui/*',
  'GET /vendor/*',
  'GET /.well-known/oauth-authorization-server',
  'GET /.well-known/oauth-protected-resource',
  'GET /.well-known/oauth-protected-resource/mcp',
  'GET /oauth/authorize',
  'POST /oauth/authorize',
  'POST /oauth/register',
  'POST /oauth/token',
  'POST /oauth/revoke',
]);
