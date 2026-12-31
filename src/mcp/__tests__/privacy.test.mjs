import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { SQLITE_BUSY_TIMEOUT_MS } from '#store/constants.mjs';
import { call, ok } from '#test/mcp-client.mjs';

import { setupMcp } from './mcp-helpers.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('MCP server', () => {
  /** @type {TestDaemon} */
  let d;
  const { clients } = setupMcp(daemon => {
    d = daemon;
  });

  it('limits proposal edits and withdrawal to the creating principal', async () => {
    const created = await ok(clients.orchestrator, 'memory_add', {
      scope: 'shared',
      title: 'Proposal',
      body: 'Check formatting',
    });
    const [id] = JSON.parse(created.text).ids;
    const refused = await call(clients.admin, 'memory_update', {
      id,
      body: 'Unauthorized',
    });
    assert.equal(refused.isError, true);
    await ok(clients.orchestrator, 'memory_update', { id, body: 'Run tests' });
    const result = await ok(clients.orchestrator, 'memory_search', {
      search: 'Run tests',
    });
    assert.equal(JSON.parse(result.text).items[0].status, 'pending');
    await ok(clients.orchestrator, 'memory_forget', { id });
  });

  it('sends a question as a message, never as an approval', async () => {
    await d.services.people.create({ name: 'Bea', roles: ['member'] });
    const sent = await ok(clients.orchestrator, 'notify_humans', {
      text: '1. Which branch? 2. Which day?',
      kind: 'question',
      to: ['Bea'],
    });

    assert.match(sent.text, /Queued for delivery \(web\)/);
    const open = await d.services.approvals.pending();
    assert.deepEqual(open, []);
  });

  it('keeps private notifications out of live events, replay and logs', async () => {
    await d.services.people.create({
      name: 'Alice',
      roles: ['owner'],
      identities: { telegram: ['12345'] },
    });
    const unknown = await call(clients.orchestrator, 'notify_humans', {
      text: 'hi',
      to: ['Nobody'],
    });
    assert.match(unknown.text, /E_NOT_FOUND/);
    const live = d.daemon.ctx.events.waitFor(
      'messaging.notify',
      () => true,
      5000
    );
    const sent = await ok(clients.orchestrator, 'notify_humans', {
      dm: true,
      text: 'Private progress update',
      kind: 'info',
      to: ['Alice'],
    });
    assert.match(sent.text, /^Joins the daily digest \(11:00\)/);
    const event = await d.services.eventsLog.latest('messaging.notify');
    assert.deepEqual(event?.data, {
      id: event?.data.id,
      kind: 'info',
      count: 1,
    });
    assert.match(String(event?.data.id), /^mo_/);
    const [audited] = await d.services.audit.list({
      action: 'messaging.notify',
    });
    assert.ok(audited?.data.client, 'names the MCP client');
    const emitted = await live;
    assert.deepEqual(emitted?.data, event?.data);
    const logs = await d.services.logs.list({
      includeAudit: true,
      q: 'Private progress update',
    });
    assert.deepEqual(logs.entries, []);
    const people = await ok(clients.observer, 'list_people');
    assert.deepEqual(people.data.people[0].platforms, ['telegram']);
    assert.equal(
      people.data.people[0].identities,
      undefined,
      'chat ids stay private'
    );
    const full = await ok(clients.admin, 'list_people');
    assert.deepEqual(full.data.people[0].identities, { telegram: ['12345'] });
  });

  it('limits the notes of an orchestrator, not what a person sends', async () => {
    const note = { text: 'All tests pass', to: ['role:owner'] };
    const own = await ok(clients.orchestrator, 'notify_humans', note);
    assert.match(own.text, /^Joins the daily digest/);
    const person = await ok(clients.admin, 'notify_humans', note);
    assert.match(person.text, /^Queued for delivery \(web\)\.$/);
    const long = { text: 'x'.repeat(401) };
    const refused = await call(clients.orchestrator, 'notify_humans', long);
    assert.match(refused.text, /at most 400 characters/);
    await ok(clients.admin, 'notify_humans', long);
  });

  it('reports projects without embedded credentials, usage and nodes', async () => {
    const project = {
      name: 'secret-repo',
      sourceKind: /** @type {const} */ ('git'),
      source: 'https://git.example.com/org/repo.git',
    };
    const source = 'https://user:hunt@er2@git.example.com/org/repo.git';
    await assert.rejects(d.services.projects.create({ ...project, source }), {
      code: 'E_INVALID',
    });
    await d.services.projects.create(project);
    // Simulate a project imported before the credential check.
    using db = new DatabaseSync(d.daemon.ctx.paths.db, {
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    db.prepare('UPDATE projects SET source = ? WHERE name = ?').run(
      source,
      project.name
    );
    const projects = await ok(clients.observer, 'list_projects');
    assert.doesNotMatch(projects.text, /hunt|er2@/);
    assert.doesNotMatch(JSON.stringify(projects.data), /hunt|er2@/);

    await d.services.usage.record({
      provider: 'codex',
      role: 'swarm',
      inputTokens: 1200,
      outputTokens: 300,
    });
    const usage = await ok(clients.observer, 'usage_summary', {
      by: 'provider',
      since: '1h',
    });
    assert.deepEqual(
      usage.data.rows.map((/** @type {any} */ row) => [
        row.key,
        row.inputTokens,
      ]),
      [['codex', 1200]]
    );
    const badSince = await call(clients.observer, 'usage_summary', {
      since: 'yesterday-ish',
    });
    assert.equal(badSince.isError, true);

    const nodes = await ok(clients.observer, 'nodes_list');
    assert.equal(nodes.data.nodes.length, 1);
    assert.match(nodes.text, /, leader\): online/);
  });

  it('lists integrations for readers without their secrets', async () => {
    const account = await d.services.accounts.create({
      provider: 'claude',
      label: 'mcp-listed',
      authKind: 'api_key',
      secret: 'sk-ant-api03-mcp-hidden',
    });
    const listed = await ok(clients.observer, 'list_integrations', {
      group: 'agent',
    });
    assert.match(
      listed.text,
      new RegExp(`agent:${account.id} \\(claude\\) mcp-listed: untested`)
    );
    assert.ok(
      listed.data.integrations.every(
        (/** @type {any} */ item) => item.group === 'agent'
      )
    );
    assert.doesNotMatch(JSON.stringify(listed.data), /mcp-hidden/);
    await d.services.accounts.remove(account.id);
  });
});
