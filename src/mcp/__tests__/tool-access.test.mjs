import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { call, connect, toolNames } from '#test/mcp-client.mjs';

import { TOOLS } from '../server.mjs';
import { setupMcp } from './mcp-helpers.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const ORCHESTRATOR_ONLY = [
  'job_split',
  'job_create_followup',
  'followups_clean_up',
  'issue_lookup',
  'job_link_issue',
  'issue_comment',
  'issue_update',
  'set_status',
  'decision_request',
  'propose_channel',
  'review_allowance',
  'list_requests',
  'request_escalate',
  'reply',
  'request_reply',
  'request_close',
  'queue_enqueue',
  'queue_cancel',
  'queue_move',
  'queue_set_priority',
  'queue_park',
  'queue_resume',
  'queue_clear',
  'job_retry',
  'job_rerun',
  'job_run_again',
  'ack_jobs',
  'notify_humans',
  'claim_work',
  'release_work',
  'list_claims',
  'nodes_files_list',
  'node_ls',
  'node_stat',
  'node_fetch',
  'node_put',
];
const AGENT_PLUS = [
  'job_spawn',
  'merge_queue_add',
  'merge_queue_list',
  'memory_add',
  'memory_update',
  'memory_forget',
  'post_request',
  'request_approval',
  'report_progress',
  'followups_add',
  'request_permission',
  'propose_checks',
];
/** Tools only a remote runner session's token lists (runner-role.test.mjs). */
const RUNNER_ONLY = new Set([
  'runner_status',
  'runner_peers',
  'runner_send',
  'runner_inbox',
]);
/** Read tools a job's agent shares, limited to its own job and requests. */
const WORKER = [
  'memory_search',
  'get_status',
  'my_requests',
  'get_replies',
  'job_get',
  'job_output',
  'job_result',
  'review_context',
];
const READ = [
  'list_notifications',
  ...WORKER,
  'get_live_status',
  'queue_list',
  'followups_list',
  'jobs_unacked',
  'list_projects',
  'list_people',
  'list_integrations',
  'search_models',
  'approvals_pending',
  'usage_summary',
  'nodes_list',
];
/** Read tools people's clients get beyond the orchestrator's. */
const OBSERVE = [
  'jobs_list',
  'node_get',
  'orchestrators_list',
  'accounts_status',
  'usage_limits',
  'git_overview',
  'updates_status',
];
/** The orchestrator's queue and request tools an operator shares. */
const STEER = [
  'queue_enqueue',
  'queue_cancel',
  'queue_move',
  'queue_set_priority',
  'queue_park',
  'queue_resume',
  'queue_clear',
  'job_retry',
  'job_rerun',
  'job_run_again',
  'reply',
  'request_reply',
  'request_close',
  'notify_humans',
  'propose_channel',
];
/** What people do by hand, which Vespiary's agents never get. */
const OPERATE = [
  'job_delete',
  'approval_cancel',
  'node_drain',
  'node_undrain',
  'node_set_capabilities',
  'runners_list',
  'runner_get',
  'runner_control',
];

describe('MCP server', () => {
  /** @type {TestDaemon} */
  let d;
  const { clients, tokens } = setupMcp(daemon => {
    d = daemon;
  });

  it('lists exactly the tools each role may use', async () => {
    const admin = await toolNames(clients.admin);
    assert.deepEqual(
      admin,
      TOOLS.map(tool => tool.name)
        .filter(name => !RUNNER_ONLY.has(name))
        .toSorted()
    );
    assert.deepEqual(
      admin,
      [
        ...ORCHESTRATOR_ONLY,
        ...AGENT_PLUS,
        ...READ,
        ...OBSERVE,
        ...OPERATE,
        'approval_deny',
        'audit_list',
        'merge_queue_settings',
        'merge_queue_manage',
        'notification_settings',
        'git_policy',
        'git_cleanup',
      ].toSorted()
    );
    const orchestrator = await toolNames(clients.orchestrator);
    assert.deepEqual(
      orchestrator,
      [...ORCHESTRATOR_ONLY, ...AGENT_PLUS, ...READ].toSorted(),
      "the orchestrator's tools stay as they were"
    );
    const agent = await toolNames(clients.agent);
    assert.deepEqual(agent, [...AGENT_PLUS, ...WORKER].toSorted());
    const observer = await toolNames(clients.observer);
    assert.deepEqual(
      observer,
      [...READ, ...OBSERVE, 'list_requests'].toSorted()
    );
    const operator = await toolNames(clients.operator);
    assert.deepEqual(
      operator,
      [
        ...READ,
        ...OBSERVE,
        ...STEER,
        ...OPERATE,
        'list_requests',
        'post_request',
      ].toSorted()
    );

    const listed = await clients.agent.listTools();
    const post = listed.tools.find(tool => tool.name === 'post_request');
    assert.equal(post?.inputSchema.additionalProperties, false);
    assert.deepEqual(post?.inputSchema.required, ['text']);
  });

  it('refuses forbidden tools, unauthenticated callers and node tokens', async () => {
    const enqueue = await call(clients.agent, 'queue_enqueue', {
      project: 'demo',
      title: 'x',
      prompt: 'y',
    });
    assert.equal(enqueue.isError, true);
    assert.match(enqueue.text, /not found/);
    const post = await call(clients.observer, 'post_request', { text: 'hi' });
    assert.equal(post.isError, true);
    const jobs = await d.services.queue.list();
    assert.equal(jobs.length, 0);

    await assert.rejects(connect(d.url), /E_UNAUTHENTICATED/);
    await assert.rejects(connect(d.url, tokens.node), /E_FORBIDDEN/);
    await assert.rejects(
      connect(d.url, 'vsp_t_0000000000aaaaaaaaaaaa_xxxxxxxxxxxxxxxxxxxxxxxx'),
      /E_UNAUTHENTICATED/
    );

    const get = await d.httpFetch('/mcp', { token: tokens.observer });
    assert.equal(get.status, 405);
  });

  it('validates tool input with zod and reports service errors as tool errors', async () => {
    const extra = await call(clients.orchestrator, 'queue_move', {
      id: 'j_x',
      to: 'sideways',
    });
    assert.equal(extra.isError, true);
    assert.match(extra.text, /Invalid arguments|invalid/i);
    const missing = await call(clients.orchestrator, 'job_get', {
      id: 'j_missing',
    });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /^E_NOT_FOUND: job j_missing not found/);
    const unknownField = await call(clients.agent, 'post_request', {
      text: 'hi',
      sudo: true,
    });
    assert.equal(unknownField.isError, true);
  });
});
