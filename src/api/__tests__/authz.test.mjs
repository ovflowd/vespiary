import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { after, before, describe, it } from 'node:test';

import { SENSITIVE } from '#access/sensitive.mjs';
import { effectivePermissions } from '#services/permissions.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { withStore } from '#test/sessions.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';
import { SECRET_LIMIT } from '../auth/schemas.mjs';
import { OPERATIONS } from '../openapi/operations/index.mjs';

/** @import { LightMyRequestResponse } from 'fastify' */
/** @import { Module } from '#src/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * The routes that answer a caller without a token, session or socket, each
 * with why: anything else must refuse one. `/metrics` is open from this host
 * only, and these requests come from elsewhere. A new public route belongs
 * here only with a reason a reviewer agrees with.
 *
 * @type {Record<string, string>}
 */
const PUBLIC = {
  'GET /healthz': 'liveness probe',
  'GET /readyz': 'readiness probe, names no internals',
  'GET /': 'the dashboard shell, no data',
  'GET /alerts': 'redirect to the dashboard, no data',
  'GET /approvals/:ref': 'redirect to the dashboard, no data',
  'GET /requests': 'redirect to the dashboard, no data',
  'GET /requests/:id': 'redirect to the dashboard, no data',
  'GET /jobs/:id': 'redirect to the dashboard, no data',
  'GET /integrations/git': 'browser OAuth callback handoff',
  'GET /assets/:digest/*': 'dashboard files, no data',
  'GET /push/*': 'static worker, manifest and icons, no subscription data',
  'GET /ui/*': 'dashboard files, no data',
  'GET /vendor/*': 'dashboard libraries, no data',
  'GET /api/v1/auth/state': 'whether to show sign-in or setup',
  'POST /api/v1/auth/setup/check': 'checks a setup code, rate limited',
  'POST /api/v1/auth/invites/check': 'checks an invite code, rate limited',
  'POST /api/v1/auth/login/options': 'passkey sign-in challenge',
  'POST /api/v1/auth/login/verify': 'passkey sign-in, checks the assertion',
  'POST /api/v1/auth/logout': "ends the caller's own session, if any",
  'POST /api/v1/auth/register/options':
    'a passkey for a setup code, an invite or a signed-in admin',
  'POST /api/v1/auth/register/verify':
    'finishes a ceremony register/options started',
  'GET /.well-known/oauth-protected-resource':
    'OAuth metadata MCP clients discover before signing in',
  'GET /.well-known/oauth-protected-resource/mcp':
    'the same metadata at the path-specific location',
  'GET /.well-known/oauth-authorization-server':
    'OAuth server metadata MCP clients discover before signing in',
  'POST /oauth/register':
    'dynamic client registration: a client id only; tokens need an admin to consent',
  'GET /oauth/authorize': 'the consent page; approving needs a signed-in admin',
  'GET /mcp': 'answers 405: MCP takes POST only',
  'DELETE /mcp': 'answers 405: MCP takes POST only',
  'GET /api/docs':
    'redirects a caller without a session or token to sign in, no data; a token needs a read role',
};

/**
 * What a job's agent token reaches besides the public routes and its own
 * job's: the agent is the caller most exposed to prompt injection, so this
 * list stays short.
 *
 * @type {Record<string, string>}
 */
const AGENT = {
  'POST /api/v1/memories': 'reads and proposes in its job scope',
  'POST /mcp': "Vespiary's tools for the job",
  'POST /api/v1/requests': 'asks the orchestrator for something',
  'POST /api/v1/approvals': 'asks a person to approve a step',
  'POST /api/v1/security/gate/audit': "the gate hook's audit line",
  'POST /api/v1/git/sign': "signs the job's own commits",
};

/**
 * What an observer token reaches besides reading: it may not change
 * anything.
 *
 * @type {Record<string, string>}
 */
const OBSERVER = {
  'POST /api/v1/notifications': 'only personal notification state',
  'POST /api/v1/memories':
    'searches and exports visible memories, web sessions may manage their own',
  'POST /mcp': 'read-only tools; the MCP server checks each tool',
  'POST /api/v1/security/gate/check':
    'asks what the gate would decide, changes nothing',
};

/**
 * The reads an observer and the orchestrator may make besides the public
 * routes: what the dashboard shows them. Every other read is an admin's and
 * must answer them 403: the audit log, tokens, secrets, passkeys, sessions
 * and invites, sign-ins in progress, chat pairing (the WhatsApp QR), runners,
 * node files and the orchestrator's pane. A new read goes here only when an
 * observer may see what it serves.
 */
const READS = new Set([
  'GET /api/v1/auth/profile',
  'GET /api/v1/followups',
  'GET /api/v1/followups/:id',
  'GET /api/v1/review/metrics',
  'GET /api/v1/notifications',
  'GET /api/docs/openapi.json',
  'GET /api/docs/redoc.standalone.js',
  'GET /api/docs/reference.mjs',
  'GET /api/v1/accounts',
  'GET /api/v1/accounts/:id',
  'GET /api/v1/accounts/:id/login',
  'GET /api/v1/approvals',
  'GET /api/v1/approvals/:ref',
  'GET /api/v1/board',
  'GET /api/v1/cluster/info',
  'GET /api/v1/cluster/status',
  'GET /api/v1/events/recent',
  'GET /api/v1/executor',
  'GET /api/v1/git',
  'GET /api/v1/git/accounts',
  'GET /api/v1/git/doctor',
  'GET /api/v1/git/mappings',
  'GET /api/v1/git/profiles',
  'GET /api/v1/groups',
  'GET /api/v1/integrations',
  'GET /api/v1/integrations/:id',
  'GET /api/v1/integrations/kinds',
  'GET /api/v1/janitor/report',
  'GET /api/v1/jobs',
  'GET /api/v1/jobs/:id',
  'GET /api/v1/jobs/:id/changes',
  'GET /api/v1/jobs/:id/diff',
  'GET /api/v1/jobs/:id/log',
  'GET /api/v1/jobs/:id/comments',
  'GET /api/v1/references/resolve',
  'GET /api/v1/references/search',
  'GET /api/v1/jobs/:id/output',
  'GET /api/v1/jobs/:id/result',
  'GET /api/v1/jobs/:id/samples',
  'GET /api/v1/jobs/:id/setup',
  'GET /api/v1/jobs/:id/usage',
  'GET /api/v1/logs',
  'GET /api/v1/messaging/brief',
  'GET /api/v1/messaging/channels',
  'GET /api/v1/messaging/channels/:id',
  'GET /api/v1/messaging/channels/:id/status',
  'GET /api/v1/messaging/platforms',
  'GET /api/v1/metrics/overview',
  'GET /api/v1/models',
  'GET /api/v1/models/catalogue',
  'GET /api/v1/nodes',
  'GET /api/v1/nodes/:id',
  'GET /api/v1/nodes/:id/limits',
  'GET /api/v1/nodes/:id/live',
  'GET /api/v1/nodes/:id/samples',
  'GET /api/v1/orchestrator/status',
  'GET /api/v1/orchestrator/doctor',
  'GET /api/v1/orchestrators',
  'GET /api/v1/orchestrators/:id/status',
  'GET /api/v1/orchestrators/:id/doctor',
  'GET /api/v1/people',
  'GET /api/v1/people/:id',
  'GET /api/v1/projects',
  'GET /api/v1/projects/:id',
  'GET /api/v1/projects/:id/checks',
  'GET /api/v1/projects/:id/check-steps',
  'GET /api/v1/projects/:id/snapshot',
  'GET /api/v1/login-tools',
  'GET /api/v1/providers',
  'GET /api/v1/providers/:id',
  'GET /api/v1/providers/:id/models',
  'GET /api/v1/providers/:id/acp',
  'GET /api/v1/queue',
  'GET /api/v1/requests',
  'GET /api/v1/requests/:id',
  'GET /api/v1/security/gate',
  'GET /api/v1/security/signer',
  'GET /api/v1/settings',
  'GET /api/v1/settings/:section',
  'GET /api/v1/settings/schema',
  'GET /api/v1/sources/remotes',
  'GET /api/v1/sources/remotes/:id',
  'GET /api/v1/sources/writes',
  'GET /api/v1/sources/writes/:id/diff',
  'GET /api/v1/sources/writes/:id/files',
  'GET /api/v1/status',
  'GET /api/v1/tasks',
  'GET /api/v1/tasks/planned',
  'GET /api/v1/tasks/planned/:id',
  'GET /api/v1/tasks/boards',
  'GET /api/v1/tasks/boards/:id',
  'GET /api/v1/tasks/boards/:id/tasks',
  'GET /api/v1/tasks/goals',
  'GET /api/v1/tasks/goals/:id',
  'GET /api/v1/capacity',
  'GET /api/v1/updates',
  'GET /api/v1/updates/releases/:component',
  'GET /api/v1/usage',
  'GET /api/v1/usage/limits',
  'GET /metrics',
  // Streams until the caller leaves, so it is not called; it serves the
  // same events as GET /api/v1/events/recent.
  'GET /api/v1/events',
  // The dashboard's live socket: any session, and refused to every token
  // (live.test.mjs). Each stream on it has the checks of its own route.
  'GET /api/v1/live',
]);

/**
 * What a dashboard session of someone who is not an owner reaches besides
 * what an observer token reaches, each route with the person action that lets
 * it in: what their roles or own permissions allow in chat, in their projects.
 * Every other route that is not public, a read or an observer's needs an
 * owner's session (an admin), the socket or an admin token.
 *
 * @type {Record<string, 'queue' | 'approve' | 'request' | 'ask'>}
 */
const ACTIONS = {
  'POST /api/v1/jobs/:id/comments': 'request',
  'POST /api/v1/queue': 'queue',
  'POST /api/v1/projects/:id/ci/fix': 'queue',
  'POST /api/v1/jobs/:id/cancel': 'queue',
  'POST /api/v1/jobs/:id/park': 'queue',
  'POST /api/v1/jobs/:id/resume': 'queue',
  'POST /api/v1/jobs/:id/retry': 'queue',
  'POST /api/v1/jobs/:id/run-again': 'queue',
  'POST /api/v1/jobs/:id/rerun': 'queue',
  'POST /api/v1/jobs/:id/move': 'queue',
  'POST /api/v1/jobs/:id/model': 'queue',
  'PATCH /api/v1/jobs/:id/model': 'queue',
  'POST /api/v1/jobs/:id/priority': 'queue',
  'POST /api/v1/approvals/:ref/approve': 'approve',
  'POST /api/v1/approvals/:ref/deny': 'approve',
  'POST /api/v1/approvals/:ref/dismiss': 'approve',
  'POST /api/v1/approvals/bulk-decide': 'approve',
  'POST /api/v1/requests': 'request',
  'POST /api/v1/tasks/planned': 'request',
  'PATCH /api/v1/tasks/planned/:id': 'request',
  'GET /api/v1/tasks/planned/issues': 'request',
  'POST /api/v1/tasks/planned/issues': 'request',
  'POST /api/v1/tasks/boards': 'request',
  'PATCH /api/v1/tasks/boards/:id': 'request',
  'DELETE /api/v1/tasks/boards/:id': 'request',
  'GET /api/v1/tasks/boards/:id/candidates': 'request',
  'POST /api/v1/tasks/boards/:id/tasks': 'request',
  'DELETE /api/v1/tasks/boards/:id/tasks/:taskId': 'request',
  'POST /api/v1/tasks/boards/:id/tasks/:taskId/move': 'request',
  'POST /api/v1/tasks/goals': 'request',
  'PATCH /api/v1/tasks/goals/:id': 'request',
  'DELETE /api/v1/tasks/goals/:id': 'request',
  // The dashboard chat: a session's own thread, refused to every token.
  'GET /api/v1/messaging/web/messages': 'ask',
  'POST /api/v1/messaging/web/messages': 'ask',
  'POST /api/v1/messaging/web/read': 'ask',
  'POST /api/v1/messaging/web/conversations': 'ask',
  'GET /api/v1/messaging/web/commands': 'ask',
  'GET /api/v1/messaging/web/uploads/:id': 'ask',
  'PUT /api/v1/messaging/web/uploads': 'ask',
  'DELETE /api/v1/messaging/web/uploads/:id': 'ask',
};

/**
 * What anybody signed in to the dashboard does with what is their own, and an
 * owner with everybody's. No token of a person who is no owner gets there.
 *
 * @type {Record<string, string>}
 */
const OWN_TOKENS = {
  'GET /api/v1/tokens': 'lists their tokens',
  'POST /api/v1/tokens': 'makes one, which may no more than they',
  'DELETE /api/v1/tokens/:id': 'ends one',
  'POST /api/v1/tokens/:id/allow': 'lets one act from an address it held',
  'PATCH /api/v1/tokens/:id': 'changes one of theirs, to no more than they may',
  'GET /api/v1/tokens/access': 'lists the switches they can turn on',
};

/**
 * OAuth routes whose caller is not a dashboard session: the client signs in
 * to them itself, or the session that saw a consent page answers it, giving
 * no more than its own rights allow.
 *
 * @type {Record<string, string>}
 */
const OAUTH = {
  'POST /oauth/token': 'the client authenticates itself',
  'POST /oauth/revoke': 'the client authenticates itself',
  'POST /oauth/authorize':
    'answers the consent page this session saw; a session that is no admin gives observer only',
};

/**
 * Gives some routes one reason.
 *
 * @param {string} reason - Why
 * @param {string[]} keys - The routes, as `METHOD /pattern`
 * @returns {Record<string, string>} The reason by route
 */
function reasons(reason, keys) {
  return Object.fromEntries(keys.map(key => [key, reason]));
}

/**
 * The routes for owners that ask for no fresh passkey
 * (`src/access/sensitive.mjs`), each with why. Every other one names its line
 * of the list in its spec, and `sudo-mode.test.mjs` tries each line. A new
 * route belongs here only with a reason a reviewer agrees with.
 *
 * @type {Record<string, string>}
 */
const NOT_SENSITIVE = {
  ...reasons('the CLI on the server alone may', [
    'POST /api/v1/people/:id/identities',
  ]),
  ...reasons('reads, and changes nothing', [
    'GET /api/v1/secrets',
    'GET /api/v1/secrets/:id',
    'GET /api/v1/backups',
    'GET /api/v1/backups/status',
    'GET /api/v1/mcp-servers',
    'GET /api/v1/merge-queue',
    'GET /api/v1/standing-approvals',
    'GET /api/v1/environment',
    'GET /api/v1/audit',
    'GET /api/v1/audit/stream',
    'GET /api/v1/projects/:id/members',
    'GET /api/v1/login-sessions/:id',
    'GET /api/v1/security/gate/audit',
    'GET /api/v1/auth/passkeys',
    'GET /api/v1/auth/sessions',
    'GET /api/v1/auth/invites',
    'GET /api/v1/mcp/clients',
    'GET /api/v1/nodes/:id/tunnel',
    'GET /api/v1/nodes/forwards',
    'GET /api/v1/nodes/files',
    'GET /api/v1/nodes/:id/files',
    'GET /api/v1/nodes/:id/files/ls',
    'GET /api/v1/nodes/:id/files/stat',
    'GET /api/v1/nodes/:id/files/content',
    'GET /api/v1/nodes/:id/files/queue',
    'GET /api/v1/files/held',
    'GET /api/v1/runners',
    'GET /api/v1/runners/doctor',
    'GET /api/v1/runners/:pool',
    'GET /api/v1/runners/:pool/logs',
    'GET /api/v1/sources/remotes/:id/browse',
    'GET /api/v1/sources/git',
    'GET /api/v1/sources/git/:account/repos',
    'GET /api/v1/sources/git/:account/branches',
    'GET /api/v1/messaging/channels/:id/groups',
    'GET /api/v1/messaging/channels/:id/members',
    'GET /api/v1/orchestrator/pane',
    'GET /api/v1/orchestrator/pane/stream',
    'GET /api/v1/orchestrators/:id/pane',
    'GET /api/v1/orchestrators/:id/pane/stream',
    'GET /api/v1/orchestrator/messages',
    'GET /api/v1/orchestrators/:id/messages',
  ]),
  ...reasons('takes something away, which must be quick', [
    'DELETE /api/v1/accounts/:id',
    'DELETE /api/v1/accounts/:id/login',
    'DELETE /api/v1/login-sessions/:id',
    'DELETE /api/v1/standing-approvals/:ref',
    'POST /api/v1/approvals/:ref/cancel',
    'DELETE /api/v1/people/:id',
    'DELETE /api/v1/people/:id/identities/:platform/:platformId',
    'DELETE /api/v1/people/:id/git/:item',
    'DELETE /api/v1/people/:id/git-links/:item',
    'DELETE /api/v1/nodes/:id',
    'DELETE /api/v1/nodes/:id/files/queue/:drop',
    'POST /api/v1/files/held/:hold/reject',
    'DELETE /api/v1/auth/passkeys/:id',
    'DELETE /api/v1/auth/sessions/:id',
    'POST /api/v1/auth/sessions/revoke-all',
    'DELETE /api/v1/auth/invites/:id',
    'DELETE /api/v1/mcp/clients/:id',
    'DELETE /api/v1/git/accounts/:id',
    'DELETE /api/v1/git/device/:id',
    'DELETE /api/v1/git/profiles/:id',
    'DELETE /api/v1/git/mappings/:project',
    'POST /api/v1/git/mappings/:project/tokens/:use/test',
    'DELETE /api/v1/runners/:pool',
    'DELETE /api/v1/updates/requests/:id',
    'DELETE /api/v1/sources/remotes/:id',
    'DELETE /api/v1/integrations/:id',
    'DELETE /api/v1/messaging/channels/:id',
    'POST /api/v1/messaging/channels/:id/disconnect',
    'POST /api/v1/messaging/channels/:id/logout',
    'DELETE /api/v1/orchestrators/:id',
    'POST /api/v1/orchestrator/messages/drop',
    'POST /api/v1/orchestrators/:id/messages/drop',
    'POST /api/v1/models/remove',
  ]),
  ...reasons('deletes a group nobody is in, so nobody gains or loses a right', [
    'DELETE /api/v1/groups/:id',
  ]),
  ...reasons('closes alerts people have seen, and the audit log keeps it', [
    'POST /api/v1/alerts/dismiss',
  ]),
  ...reasons(
    'previews or publishes an issue with project steering rights and issue writes enabled',
    [
      'GET /api/v1/tasks/planned/:id/issue',
      'POST /api/v1/tasks/planned/:id/issue',
    ]
  ),
  ...reasons('handles jobs and requests: it lands nothing', [
    'POST /api/v1/capacity/reset',
    'POST /api/v1/followups/job',
    'POST /api/v1/tasks/planned/:id/move',
    'GET /api/v1/tasks/planned/:id/start',
    'POST /api/v1/tasks/planned/:id/start',
    'GET /api/v1/tasks/planned/:id/jobs',
    'POST /api/v1/tasks/planned/:id/jobs',
    'DELETE /api/v1/tasks/planned/:id/jobs/:jobId',
    'GET /api/v1/tasks/goals/:id/start',
    'POST /api/v1/tasks/goals/:id/start',
    'POST /api/v1/tasks/goals/:id/pause',
    'POST /api/v1/followups/clean-up',
    'POST /api/v1/followups/:id/dismiss',
    'POST /api/v1/followups/:id/export',
    'POST /api/v1/queue/clear',
    'POST /api/v1/jobs/:id/review-loop',
    'POST /api/v1/review/loops/dismiss',
    'POST /api/v1/jobs/:id/stop-autopilot',
    'POST /api/v1/jobs/:id/stack',
    'POST /api/v1/jobs/:id/node',
    'DELETE /api/v1/jobs/:id',
    'POST /api/v1/jobs/delete',
    'POST /api/v1/requests/close-obsolete',
    'POST /api/v1/requests/:id/reply',
    'POST /api/v1/requests/:id/close',
    'POST /api/v1/requests/:id/reopen',
    'PUT /api/v1/board',
    'POST /api/v1/approvals',
    'POST /api/v1/projects/:id/ci/leave',
    'POST /api/v1/projects/:id/ci/refresh',
    'POST /api/v1/projects/:id/pull',
    'POST /api/v1/janitor/run',
    'POST /api/v1/security/gate/audit',
    'POST /api/v1/git/sign',
    'POST /api/v1/messaging/notify',
    'POST /api/v1/messaging/brief',
  ]),
  ...reasons("pushes a job's own branch: protected branches are refused", [
    'POST /api/v1/jobs/:id/push',
    'POST /api/v1/jobs/:id/recover-push',
  ]),
  ...reasons('deletes landed branches from a confirmed plan, or restores one', [
    'POST /api/v1/git/cleanup',
  ]),
  ...reasons('starts or stops what an owner set up before', [
    'POST /api/v1/nodes/:id/drain',
    'POST /api/v1/nodes/:id/undrain',
    'PATCH /api/v1/nodes/:id/capabilities',
    'POST /api/v1/runners/:pool/:action',
    'POST /api/v1/messaging/channels/:id/connect',
    'POST /api/v1/orchestrator/start',
    'POST /api/v1/orchestrator/stop',
    'POST /api/v1/orchestrator/restart',
    'POST /api/v1/orchestrator/nudge',
    'POST /api/v1/orchestrators/:id/start',
    'POST /api/v1/orchestrators/:id/stop',
    'POST /api/v1/orchestrators/:id/restart',
    'POST /api/v1/orchestrators/:id/nudge',
  ]),
  ...reasons(
    'connects a service: it gives nobody a way in, and takes no command',
    [
      'POST /api/v1/accounts',
      'PATCH /api/v1/accounts/:id',
      'POST /api/v1/accounts/:id/login',
      'GET /api/v1/login-sessions/:id/qr',
      'POST /api/v1/login-sessions/:id/code',
      'POST /api/v1/sources/remotes',
      'PATCH /api/v1/sources/remotes/:id',
      'POST /api/v1/sources/remotes/:id/pin',
      'POST /api/v1/messaging/channels/:id/group',
      'POST /api/v1/orchestrators',
      'PATCH /api/v1/orchestrators/:id',
    ]
  ),
  ...reasons('makes a copy that stays on the server; reading it asks', [
    'POST /api/v1/backups',
  ]),
  ...reasons('installs one of a fixed list of sign-in tools', [
    'POST /api/v1/login-tools/:id',
  ]),
  ...reasons('picks among Git accounts and profiles added before', [
    'PUT /api/v1/git/mappings/:project',
  ]),
  ...reasons('goes on with a sign-in that was confirmed when it started', [
    'POST /api/v1/git/device/:id/poll',
    'GET /api/v1/git/device/:id/qr',
    'POST /api/v1/git/hosts/oauth/finish',
    'GET /api/v1/runners/:pool/login',
  ]),
  ...reasons('moves files within folders a node shares, by its own config', [
    'PUT /api/v1/nodes/:id/files/content',
    'PATCH /api/v1/nodes/:id/files/policy',
    'POST /api/v1/files/held/:hold/accept',
  ]),
  ...reasons('checks something, and changes no right or command', [
    'POST /api/v1/accounts/:id/test',
    'POST /api/v1/git/accounts/:id/test',
    'POST /api/v1/providers/:id/conform',
    'POST /api/v1/git/accounts/:id/verify-grants',
    'POST /api/v1/git/profiles/:id/check',
    'POST /api/v1/git/hosts/discover',
    'POST /api/v1/git/hosts/permissions',
    'POST /api/v1/sources/remotes/:id/scan',
    'POST /api/v1/sources/remotes/:id/test',
    'POST /api/v1/integrations/:id/test',
    'POST /api/v1/messaging/channels/:id/test',
    'POST /api/v1/people/identity-names',
    'POST /api/v1/updates/check',
  ]),
  ...reasons('records that a person read something', [
    'POST /api/v1/integrations/terms/install',
    'POST /api/v1/integrations/:id/terms',
    'POST /api/v1/auth/wizard',
  ]),
};

/**
 * What a dashboard session of anybody who may read reaches of their own, and
 * no token and no agent: nobody else can connect Git for a person.
 *
 * @type {Record<string, string>}
 */
const OWN = {
  ...reasons('browser notifications belong to the dashboard session', [
    'GET /api/v1/notifications/push',
    'POST /api/v1/notifications/push',
    'POST /api/v1/notifications/push/check',
    'POST /api/v1/notifications/push/:id/test',
    'DELETE /api/v1/notifications/push/:id',
  ]),
  ...reasons('their own Git accounts and names', [
    'GET /api/v1/auth/profile/git',
    'POST /api/v1/auth/profile/git/accounts',
    'PATCH /api/v1/auth/profile/git/accounts/:id',
    'DELETE /api/v1/auth/profile/git/accounts/:id',
    'POST /api/v1/auth/profile/git/accounts/:id/test',
    'POST /api/v1/auth/profile/git/device',
    'POST /api/v1/auth/profile/git/device/:id/poll',
    'GET /api/v1/auth/profile/git/device/:id/qr',
    'DELETE /api/v1/auth/profile/git/device/:id',
    'POST /api/v1/auth/profile/git/profiles',
    'PATCH /api/v1/auth/profile/git/profiles/:id',
    'DELETE /api/v1/auth/profile/git/profiles/:id',
    'GET /api/v1/auth/profile/git/links',
    'POST /api/v1/auth/profile/git/links',
    'POST /api/v1/auth/profile/git/links/finish',
    'DELETE /api/v1/auth/profile/git/links/:id',
  ]),
  'POST /api/v1/integrations/terms/challenge':
    'the terms of the account they connect',
};

/** The origin dashboard sessions send, set as `dashboard.origins`. */
const ORIGIN = 'https://hive.example';

/**
 * Whether a route is one of the reads in `READS`.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @returns {boolean} True when it is
 */
const isRead = key => READS.has(key);

/**
 * The right a dashboard session needs for a route: none for a public one,
 * `read` for what an observer token reaches, `own` for what is one's own, the
 * person action `ACTIONS` lists, or `admin` for anything else.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @returns {string} The right
 */
const rightOf = key => {
  if (Object.hasOwn(PUBLIC, key) || Object.hasOwn(OAUTH, key)) {
    return 'public';
  }

  if (
    isRead(key) ||
    Object.hasOwn(OBSERVER, key) ||
    Object.hasOwn(OWN_TOKENS, key)
  ) {
    return 'read';
  }

  if (Object.hasOwn(OWN, key)) {
    return 'own';
  }

  return ACTIONS[key] ?? 'admin';
};

/** Where a node token may go: the satellite API, and nothing else. */
const CLUSTER_API = '/api/v1/cluster/';

/**
 * A concrete path for a route pattern: every parameter gets a value that
 * names nothing.
 *
 * @param {string} url - The route pattern, such as `/api/v1/jobs/:id`
 * @returns {string} The path
 */
const concrete = url =>
  url.replaceAll(/:[A-Za-z]+/g, 'x0').replaceAll('*', 'x0');

/** @type {TestDaemon} */
let d;

/**
 * The last caller's host. Each case calls from a host of its own, so none
 * runs into the rate limit another case's calls used up.
 */
let host = 0;

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
});

after(() => d.stop());

/**
 * Every route the daemon serves as `METHOD /pattern`, one per method, without
 * the HEAD and OPTIONS routes Fastify adds.
 *
 * @returns {string[]} The routes
 */
const routeKeys = () => {
  /** @type {Set<string>} */
  const keys = new Set();

  for (const { method, url } of d.daemon.server.routes) {
    for (const one of [method].flat()) {
      if (one !== 'HEAD' && one !== 'OPTIONS') {
        keys.add(`${one} ${url}`);
      }
    }
  }

  return [...keys];
};

/**
 * Calls every route once, from another host, and lists those that did not
 * refuse the caller.
 *
 * @param {Record<string, string>} headers - The caller's headers
 * @param {(key: string) => boolean} allowed - Whether the caller may reach a
 * route, given as `METHOD /pattern`; those are not called
 * @param {number[]} [refusals] - The statuses that refuse the caller
 * @returns {Promise<{ reached: string[], count: number }>} The routes that
 * answered otherwise, and how many were called
 */
const callEveryRoute = async (headers, allowed, refusals = [401, 403]) => {
  const { app } = d.daemon.server;
  /** @type {string[]} */
  const reached = [];
  const remoteAddress = `203.0.113.${++host}`;
  let count = 0;

  for (const key of routeKeys()) {
    if (allowed(key)) {
      continue;
    }

    count += 1;
    const [method = '', url = ''] = key.split(' ');
    const body = method !== 'GET' && method !== 'DELETE';
    const response = await app.inject({
      method: /** @type {any} */ (method),
      url: concrete(url),
      remoteAddress,
      headers: body
        ? { ...headers, 'content-type': 'application/json' }
        : headers,
      ...(body ? { payload: {} } : {}),
    });

    if (!refusals.includes(response.statusCode)) {
      reached.push(`${key} answered ${response.statusCode}`);
    }
  }

  return { reached, count };
};

/**
 * A bearer header for a new token of a role.
 *
 * @param {'agent' | 'runner' | 'observer' | 'orchestrator' | 'node'} role - The role
 * @param {string} [scope] - What the token is limited to
 * @returns {Promise<Record<string, string>>} The headers
 */
const bearer = async (role, scope) => {
  const { token } = await d.services.tokens.create({
    label: `authz-${role}`,
    role,
    ...(scope && { scope }),
  });

  return { authorization: `Bearer ${token}` };
};

/**
 * Whether a route is open to everyone or listed for a caller.
 *
 * @param {Record<string, string>} [extra] - The caller's own routes
 * @returns {(key: string) => boolean} The check
 */
const listed =
  (extra = {}) =>
  key =>
    Object.hasOwn(PUBLIC, key) || Object.hasOwn(extra, key);

/**
 * Sends the headers of a request with a 200 MB body, and none of the body.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @param {Record<string, string>} [headers] - The caller's headers
 * @returns {Promise<{ status: number, remaining: number } | null>} The answer
 * and what the rate limit leaves, or null when the daemon waits for the body
 */
const answerToHeaders = async (key, headers) => {
  const [method = '', url = ''] = key.split(' ');
  const request = httpRequest(`${d.url}${concrete(url)}`, {
    method,
    agent: false,
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'content-length': 200_000_000,
    },
  });
  request.flushHeaders();

  try {
    const [response] = await once(request, 'response', {
      signal: AbortSignal.timeout(5000),
    });

    return {
      status: response.statusCode,
      remaining: Number(response.headers['x-ratelimit-remaining']),
    };
  } catch {
    return null;
  } finally {
    request.on('error', () => {});
    request.destroy();
  }
};

describe('route authorization', () => {
  it('refuses an anonymous caller on every route that is not public', async () => {
    const { reached, count } = await callEveryRoute({}, listed());
    assert.ok(count > 100, `only ${count} routes were found`);
    assert.deepEqual(reached, [], 'routes an anonymous caller got through');
  });

  it('refuses a caller before it reads the body, and counts it against the rate limit', async () => {
    const keys = routeKeys().filter(
      key =>
        !key.startsWith('GET ') &&
        !Object.hasOwn(PUBLIC, key) &&
        !Object.hasOwn(OAUTH, key)
    );
    assert.ok(keys.length > 100, `only ${keys.length} routes were found`);
    /** @type {string[]} */
    const others = [];
    /** @type {number[]} */
    const remaining = [];

    // Each route with its own limit counts refusals in its own bucket.
    const separate = new Set([
      'POST /api/v1/notifications/push',
      'POST /api/v1/notifications/push/:id/test',
    ]);
    for (const key of keys) {
      const answer = await answerToHeaders(key);

      if (answer?.status !== 401) {
        others.push(`${key} answered ${answer?.status ?? 'nothing'}`);
      }

      if (separate.has(key)) {
        assert.equal(answer?.remaining, SECRET_LIMIT.rateLimit.max - 1, key);
        const again = await answerToHeaders(key);
        assert.equal(again?.status, 401, key);
        assert.equal(again?.remaining, SECRET_LIMIT.rateLimit.max - 2, key);
      } else {
        remaining.push(answer?.remaining ?? 0);
      }
    }

    assert.deepEqual(others, []);
    assert.equal(
      (remaining[0] ?? 0) - (remaining.at(-1) ?? 0),
      keys.length - separate.size - 1,
      'every refused request counts'
    );

    const observer = await bearer('observer');
    const low = await answerToHeaders(
      'PUT /api/v1/nodes/:id/files/content',
      observer
    );
    assert.equal(low?.status, 403);
  });

  it("refuses an agent token everything but the agent routes and its own job's", async () => {
    const headers = await bearer('agent', 'job:another');
    const { reached } = await callEveryRoute(headers, listed(AGENT));
    assert.deepEqual(reached, [], "routes another job's agent got through");
  });

  it('lets a remote runner token reach MCP and nothing else', async () => {
    const headers = await bearer('runner', 'runner:pool');
    const { reached } = await callEveryRoute(
      headers,
      listed({ 'POST /mcp': 'its tools' })
    );
    assert.deepEqual(reached, [], 'routes a runner session got through');
  });

  it('lets an observer token read what it may and change nothing', async () => {
    const headers = await bearer('observer');
    const { reached, count } = await callEveryRoute(
      headers,
      key => isRead(key) || listed(OBSERVER)(key)
    );
    assert.ok(count > 70, `only ${count} routes were called`);
    assert.deepEqual(reached, [], 'routes an observer got through');
  });

  it("keeps the orchestrator's token out of an admin's reads", async () => {
    const headers = await bearer('orchestrator');
    // The orchestrator changes much of Vespiary, so only reads are called.
    const { reached, count } = await callEveryRoute(
      headers,
      key => !key.startsWith('GET ') || isRead(key) || listed()(key)
    );
    assert.ok(count > 20, `only ${count} reads were called`);
    assert.deepEqual(reached, [], "an admin's reads the orchestrator got");
  });

  it('keeps a node token to the satellite API', async () => {
    const headers = await bearer('node');
    const cluster = routeKeys().filter(key =>
      key.split(' ')[1]?.startsWith(CLUSTER_API)
    );
    assert.ok(cluster.length > 5, 'the satellite API was found');
    const { reached } = await callEveryRoute(
      headers,
      key => listed()(key) || cluster.includes(key)
    );
    assert.deepEqual(reached, [], 'routes a node token got through');
  });

  it('gives every route for owners a line of the list of sensitive actions, or a reason to be on none', () => {
    const lines = new Map(
      d.daemon.server.routes.flatMap(({ method, url, sensitive }) =>
        method.map(one => [`${one} ${url}`, sensitive])
      )
    );
    const forOwners = routeKeys().filter(
      key => rightOf(key) === 'admin' && !key.includes(` ${CLUSTER_API}`)
    );
    assert.ok(forOwners.length > 100, `only ${forOwners.length} were found`);
    const unexplained = forOwners.filter(
      key => !lines.get(key) && !Object.hasOwn(NOT_SENSITIVE, key)
    );
    assert.deepEqual(unexplained, [], 'routes for owners without either');
    const both = Object.keys(NOT_SENSITIVE).filter(
      key => lines.get(key) || !forOwners.includes(key)
    );
    assert.deepEqual(both, [], 'reasons nobody needs');
    const unknown = [...lines.values()]
      .flatMap(names => names ?? [])
      .filter(name => !Object.hasOwn(SENSITIVE, name));
    assert.deepEqual(unknown, []);
  });

  it('lists no allowed route that no longer exists', () => {
    const served = new Set(routeKeys());
    const stale = [
      ...Object.keys(PUBLIC),
      ...Object.keys(AGENT),
      ...Object.keys(OBSERVER),
      ...Object.keys(ACTIONS),
      ...Object.keys(OAUTH),
      ...Object.keys(OWN_TOKENS),
      ...Object.keys(OWN),
      ...READS,
    ].filter(key => !served.has(key));
    assert.deepEqual(stale, []);
  });
});

/**
 * Headers of a dashboard session of a new person with these roles and own
 * permissions.
 *
 * @param {string} name - The person's name
 * @param {any} person - Their roles and permissions
 * @returns {Promise<Record<string, string>>} The cookie and the origin
 */
const sessionOf = async (name, person) => {
  const created = await d.services.people.create({ name, ...person });
  const { headers: signed } = await testSession(d.services, {
    credentialId: `cred-${name}`,
    personId: created.id,
    userLabel: `${name}'s laptop`,
  });

  return {
    ...signed,
    origin: ORIGIN,
  };
};

/**
 * Calls the routes a session may reach with a person action, and lists those
 * that refused it.
 *
 * @param {Record<string, string>} headers - The session's headers
 * @param {string[]} actions - Its person's actions
 * @returns {Promise<string[]>} The refused routes
 */
const refusedActions = async (headers, actions) => {
  /** @type {string[]} */
  const refused = [];
  const remoteAddress = `203.0.113.${++host}`;

  for (const [key, action] of Object.entries(ACTIONS)) {
    if (!actions.includes(action)) {
      continue;
    }

    const [method = '', url = ''] = key.split(' ');
    const response = await d.daemon.server.app.inject({
      method: /** @type {any} */ (method),
      url: concrete(url),
      remoteAddress,
      headers: { ...headers, 'content-type': 'application/json' },
      payload: {},
    });

    if (response.statusCode === 401 || response.statusCode === 403) {
      refused.push(`${key} answered ${response.statusCode}`);
    }
  }

  return refused;
};

describe('dashboard sessions by role', () => {
  before(() => d.services.settings.update('dashboard', { origins: [ORIGIN] }));

  it("gives every route a right, as the API reference's roles say", () => {
    const operations = new Map(
      OPERATIONS.map(op => [`${op.method} ${op.path}`, op])
    );
    const mismatched = routeKeys().filter(key => {
      const op = operations.get(key);
      const right = rightOf(key);

      if (!op) {
        return false;
      }

      return (
        (op.action ?? null) !== (ACTIONS[key] ?? null) ||
        (right === 'admin' && op.roles.includes('observer'))
      );
    });
    assert.deepEqual(mismatched, []);
    const documented = OPERATIONS.filter(op => op.action).length;
    assert.equal(documented, Object.keys(ACTIONS).length);
  });

  for (const role of /** @type {const} */ ([
    'approver',
    'member',
    'observer',
  ])) {
    it(`lets the session of a person with the ${role} role read and take only its actions, refusing the rest with 403`, async () => {
      const headers = await sessionOf(`authz-${role}`, { roles: [role] });
      const { actions } = effectivePermissions({ roles: [role] });
      const allowed = (/** @type {string} */ key) => {
        const right = rightOf(key);

        return (
          right === 'public' ||
          right === 'read' ||
          right === 'own' ||
          actions.includes(/** @type {any} */ (right))
        );
      };
      const { reached, count } = await callEveryRoute(headers, allowed, [403]);
      assert.ok(count > 100, `only ${count} routes were called`);
      assert.deepEqual(reached, [], `routes the ${role} got through`);
      const refused = await refusedActions(headers, actions);
      assert.deepEqual(refused, [], `actions the ${role} was refused`);
    });
  }

  it("follows a person's own permissions instead of their roles", async () => {
    const headers = await sessionOf('authz-custom', {
      roles: ['observer'],
      permissions: { actions: ['approve'] },
    });
    const refused = await refusedActions(headers, ['approve']);
    assert.deepEqual(refused, []);
    const { reached } = await callEveryRoute(
      headers,
      key => rightOf(key) !== 'queue' && rightOf(key) !== 'request',
      [403]
    );
    assert.deepEqual(reached, []);
  });

  it('refuses somebody in no group everything, reading too', async () => {
    const headers = await sessionOf('authz-nobody', { groups: [] });
    const { reached, count } = await callEveryRoute(
      headers,
      key => rightOf(key) === 'public',
      [403]
    );
    assert.ok(count > 200, `only ${count} routes were called`);
    assert.deepEqual(reached, [], 'routes somebody in no group got through');
  });

  it('never returns another person’s memory to an owner', async () => {
    const member = await sessionOf('memory-member', { roles: ['member'] });
    const owner = await sessionOf('memory-owner', { roles: ['owner'] });
    const url = '/api/v1/memories';
    const created = await d.daemon.server.app.inject({
      url,
      method: 'POST',
      headers: member,
      payload: {
        action: 'create',
        scope: 'person',
        title: 'Private note',
        body: 'Pink orchid',
      },
    });
    assert.equal(created.statusCode, 200);
    for (const action of ['list', 'export']) {
      const response = await d.daemon.server.app.inject({
        url,
        method: 'POST',
        headers: owner,
        payload: { action, search: 'orchid' },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().items, []);
    }
    const denied = await d.daemon.server.app.inject({
      url,
      method: 'POST',
      headers: owner,
      payload: { action: 'delete', id: created.json().ids[0] },
    });
    assert.equal(denied.statusCode, 404);
  });

  it("gives an owner's session everything", async () => {
    const headers = await sessionOf('authz-owner', { roles: ['owner'] });
    for (const url of ['/api/v1/tokens', '/api/v1/audit', '/api/v1/runners']) {
      const response = await d.daemon.server.app.inject({
        url,
        headers,
        remoteAddress: `203.0.113.${++host}`,
      });
      assert.equal(response.statusCode, 200, url);
    }
  });
});

/**
 * The status the token list, an admin's read, answers a token with.
 *
 * @param {string} token - The token
 * @returns {Promise<number>} The status
 */
const statusOf = async token => {
  const response = await d.daemon.server.app.inject({
    url: '/api/v1/tokens',
    headers: { authorization: `Bearer ${token}` },
    remoteAddress: `203.0.113.${++host}`,
  });

  return response.statusCode;
};

/**
 * Creates an admin token over REST.
 *
 * @param {Record<string, string>} headers - Who creates it
 * @returns {Promise<string>} The token
 */
const mint = async headers => {
  const response = await d.daemon.server.app.inject({
    method: 'POST',
    url: '/api/v1/tokens',
    headers,
    payload: { label: 'script', permissions: ['owner'] },
  });
  assert.equal(response.statusCode, 201, response.body);

  return response.json().token;
};

describe('the API tokens of someone who is no longer an owner', () => {
  before(() => d.services.settings.update('dashboard', { origins: [ORIGIN] }));

  it('stop working, with those made through them, when the person is demoted or removed', async () => {
    await d.services.people.create({ name: 'token-stays', roles: ['owner'] });
    /** @type {[string, { method: string, body?: unknown }][]} */
    const changes = [
      ['demoted', { method: 'PATCH', body: { roles: ['member'] } }],
      ['removed', { method: 'DELETE' }],
    ];

    for (const [name, change] of changes) {
      const session = await sessionOf(`token-${name}`, { roles: ['owner'] });
      const own = await mint(session);
      const minted = await d.services.tokens.verify(own);
      await withStore(d, store => allowToken(store, String(minted?.id)));
      const machine = await d.daemon.server.app.inject({
        method: 'POST',
        url: '/api/v1/nodes/join-tokens',
        headers: { authorization: `Bearer ${own}` },
        payload: { name },
      });
      assert.equal(machine.statusCode, 201, machine.body);
      const through = machine.json().token.token;
      const works = await d.services.tokens.verify(through);
      assert.equal(works?.role, 'node');
      const status = await statusOf(own);
      assert.equal(status, 200, name);

      const person = await d.services.people.get(`token-${name}`);
      const changed = await d.adminFetch(`/api/v1/people/${person.id}`, change);
      assert.ok(changed.ok, name);
      await changed.body?.cancel();

      for (const token of [own, through]) {
        const ended = await d.services.tokens.verify(token);
        assert.equal(ended, null, name);
      }
    }

    const [removal] = await d.services.audit.list({ action: 'person.delete' });
    assert.deepEqual(removal?.data, {
      name: 'token-removed',
      passkeys: 1,
      accessRevoked: 2,
    });
  });

  it('are not made by a request the demotion overtakes, nor posing as an MCP client', async t => {
    const { people, tokens, joinCodes } = d.services;
    const session = await sessionOf('token-racer', { roles: ['owner'] });
    const person = await people.get('token-racer');
    /**
     * Posts as the owner, whose session is still good when it arrives.
     *
     * @param {string} url - The route
     * @param {Record<string, unknown>} payload - The body
     * @returns {Promise<LightMyRequestResponse>} The answer
     */
    const post = (url, payload) =>
      d.daemon.server.app.inject({
        method: 'POST',
        url,
        headers: session,
        payload,
      });

    const posing = await post('/api/v1/tokens', {
      label: 'posing',
      role: 'node',
      scope: 'oauth:oc_1',
    });
    assert.equal(posing.statusCode, 400);
    assert.match(posing.json().error.message, /sign in/);

    for (const [service, method] of /** @type {[any, string][]} */ ([
      [tokens, 'createFor'],
      [joinCodes, 'create'],
    ])) {
      const create = service[method];
      t.mock.method(service, method, async (/** @type {any} */ input) => {
        await people.update(person.id, { roles: ['member'] });

        return create(input);
      });
    }

    for (const [url, payload] of /** @type {const} */ ([
      ['/api/v1/tokens', { label: 'late', permissions: ['owner'] }],
      ['/api/v1/nodes/join-tokens', { name: 'late' }],
    ])) {
      await people.update(person.id, { roles: ['owner'] });
      const late = await post(url, payload);
      assert.equal(late.statusCode, 403, `${url}: ${late.body}`);
    }

    const stored = await tokens.list();
    assert.ok(!stored.some(token => token.label === 'late'));
  });
});
