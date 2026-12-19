import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { DAY_MS } from '#core/constants.mjs';
import { pruneTables } from '#janitor/tables.mjs';
import {
  canonical,
  catalogBody,
  changeCatalog,
  namespace,
  readCatalog,
} from '#services/catalog.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { acknowledge } from '#test/terms.mjs';
import { mergeActivity } from '#web/pages/integrations/activity.mjs';
import {
  actionFor,
  listings,
  starters,
} from '#web/pages/integrations/listings.mjs';

/** @import {TestDaemon} from '#test/types.d.ts' */

const server = { ...starters[0], version: '1' };
const { name } = server;
const projects = { A: false, B: true };

/** @param {TestDaemon} d - Owner socket
 * @param {any} body - Marketplace action */
async function apply(d, body) {
  const kind = body.action === 'install' ? 'marketplace' : 'mcp';
  let terms = {};
  if (['install', 'save'].includes(body.action)) {
    terms = await acknowledge(d, kind);
  }
  const response = await d.adminFetch('/api/v1/mcp-servers', {
    method: 'POST',
    body: { ...body, ...terms },
  });
  await expectJson(response, 200);
}

/** @param {TestDaemon} d - Owner socket
 * @param {string} version - Next publication */
async function publish(d, version) {
  const declaration = { ...server, version };
  const checksum = hash('sha256', canonical(declaration));
  await writeFile(
    join(d.home, 'index.json'),
    JSON.stringify([{ server: declaration, checksum }])
  );
  await apply(d, { action: 'refresh', name: 'docs' });
  const catalog = await readCatalog(d.services);
  const item = listings(catalog).find(row => row.checksum === checksum);
  const action = actionFor(item);
  assert.ok('checksum' in action);
  return action;
}

/** @param {TestDaemon} d - Owner socket */
async function install(d) {
  await apply(d, { action: 'hub', hub: { name: 'docs', url: d.home } });
  const pin = await publish(d, '1');
  await apply(d, { ...pin, global: true, projects });
}

/** @param {TestDaemon} d - Owner opening the installed server in a tab */
async function openServer(d) {
  const catalog = await readCatalog(d.services);
  const item = listings(catalog).find(row => row.name === name && row.entry);
  const action = actionFor(item);
  assert.ok('server' in action);
  return action;
}

it('rejects a project toggle from an older tab before requesting approval', async t => {
  await using d = await startTestDaemon();
  await install(d);
  const stale = await openServer(d);
  const update = await publish(d, '2');
  await apply(d, update);
  const current = await openServer(d);
  current.server.global = false;
  current.server.jobs = { job1: true };
  current.server.tools[0].policy = 'deny';
  await apply(d, current);
  const saved = await readCatalog(d.services);
  assert.ok(saved);
  await d.services.approvals.decide(saved.servers[name].approvalId, {
    approve: true,
    by: 'owner',
    via: 'cli',
    roles: ['owner'],
  });
  const approved = await readCatalog(d.services);
  assert.ok(approved?.servers[name].approved);
  assert.equal(approved.servers[name].server.version, '2');
  assert.equal(approved.servers[name].checksum, update.checksum);

  const create = t.mock.method(d.services.approvals, 'create');
  stale.server.projects.A = true;
  const terms = await acknowledge(d, 'mcp');
  const response = await d.adminFetch('/api/v1/mcp-servers', {
    method: 'POST',
    body: { ...stale, ...terms },
  });
  assert.equal(response.status, 409);
  assert.equal(create.mock.callCount(), 0);
  const after = await readCatalog(d.services);
  assert.deepEqual(after, approved);
});

it('keeps local removal, configuration, updates and receipts after 366 days of audit cleanup', async () => {
  await using d = await startTestDaemon();
  await apply(d, { action: 'save', server });
  await apply(d, { action: 'remove', kind: 'servers', name });
  await install(d);
  const draft = await openServer(d);
  await apply(d, { ...draft, server: { ...server, policy: 'once' } });
  const update = await publish(d, '2');
  await apply(d, update);
  /** Read the same joined timeline as the dashboard. */
  const activity = async () => {
    const response = await d.adminFetch('/api/v1/audit?area=integrations');
    const page = await expectJson(response, 200);
    const catalog = await readCatalog(d.services);
    return mergeActivity(page.entries, catalog?.history ?? [], true);
  };
  const before = await activity();
  assert.equal(before.length, 5);
  assert.ok(
    before.some(
      row => row.event === 'update' && row.before === '1' && row.after === '2'
    )
  );
  assert.equal(before.filter(row => row.receipt).length, 2);
  const settings = await d.services.settings.get('janitor');
  await pruneTables(
    {
      now: Date.now() + 366 * DAY_MS,
      services: d.services,
      paths: d.daemon.ctx.paths,
      apply: true,
      level: 0,
      busy: new Set(),
      satellite: false,
      idleMs: 0,
      retentionDays: 0,
      nodeFilesDays: 0,
      record() {},
    },
    settings
  );
  const audit = await d.services.audit.list();
  assert.deepEqual(audit, []);
  const after = await activity();
  assert.deepEqual(after, before);
});

it('updates a pre-metadata installation using the scope selected on main', async () => {
  await using d = await startTestDaemon();
  await install(d);
  // Main recorded the receipt but stored only the approval and server.
  const legacy = await d.services.kv.get(namespace, 'catalog');
  delete legacy.servers[name].hub;
  delete legacy.servers[name].checksum;
  await d.services.kv.set(namespace, 'catalog', legacy);
  const update = await publish(d, '2');
  const recovered = await readCatalog(d.services);
  assert.equal(recovered?.servers[name].hub, 'docs');
  assert.equal(recovered?.servers[name].checksum, legacy.history[0].checksum);
  await apply(d, update);
  const next = await readCatalog(d.services);
  assert.deepEqual(next?.servers[name].server.projects, projects);
  assert.equal(next?.servers[name].server.global, true);
  assert.equal(next?.servers[name].server.version, '2');
});

it('keeps job overrides and edited policies in the approval for the new version', async () => {
  await using d = await startTestDaemon();
  await install(d);
  const jobs = { job1: false, job2: true };
  const draft = await openServer(d);
  await apply(d, {
    ...draft,
    server: {
      ...server,
      projects,
      jobs,
      policy: 'once',
      tools: [{ ...server.tools[0], policy: 'deny' }],
    },
  });
  const edited = await readCatalog(d.services);
  const update = await publish(d, '2');
  await apply(d, update);
  const next = await readCatalog(d.services);
  const entry = next?.servers[name];
  assert.ok(entry);
  assert.deepEqual(entry.server.jobs, jobs);
  assert.equal(entry.server.policy, 'once');
  assert.equal(entry.server.tools[0].policy, 'deny');
  assert.equal(edited?.servers[name].checksum, edited?.history?.[0].checksum);
  assert.notEqual(entry.approvalId, edited?.servers[name].approvalId);
  assert.equal(entry.approved, false);
  const approval = await d.services.approvals.get(entry.approvalId);
  assert.deepEqual(approval.detail.server, entry.server);
});

it('requires review of lost tools and launch settings against the installed revision', async () => {
  await using d = await startTestDaemon();
  await install(d);
  const edited = {
    ...server,
    command: 'custom',
    tools: [
      ...server.tools,
      { name: 'write', description: 'Edit', policy: 'deny' },
    ],
  };
  const draft = await openServer(d);
  await apply(d, { ...draft, server: edited });
  const update = await publish(d, '2');
  const unreviewed = catalogBody.parse({
    ...update,
    reviewedRevision: undefined,
  });
  await assert.rejects(changeCatalog(d.services, unreviewed), /command.*write/);
  const catalog = await readCatalog(d.services);
  const item = listings(catalog).find(row => row.checksum === update.checksum);
  assert.match(item.update.changes.join(' '), /command.*write/);
  await apply(d, {
    action: 'save',
    reviewedRevision: catalog?.servers[name].revision,
    server: { ...edited, policy: 'once' },
  });
  await assert.rejects(
    changeCatalog(d.services, catalogBody.parse(update)),
    /changed during review/
  );
  const current = await readCatalog(d.services);
  const reviewed = listings(current).find(
    row => row.checksum === update.checksum
  );
  await apply(d, actionFor(reviewed));
  const next = await readCatalog(d.services);
  assert.equal(next?.servers[name].server.policy, 'once');
  assert.equal(next?.servers[name].server.transport, 'stdio');
  assert.equal(next.servers[name].server.command, server.command);
});

it('rolls back the catalog and receipt when Activity cannot be recorded', async t => {
  await using d = await startTestDaemon();
  await install(d);
  const update = await publish(d, '2');
  const before = await readCatalog(d.services);
  const { record } = d.services.audit;
  t.mock.method(
    d.services.audit,
    'record',
    async (/** @type {Parameters<typeof record>[0]} */ entry) => {
      if (entry.action === 'mcp-server.install') {
        throw new Error('write failed');
      }
      return record(entry);
    }
  );
  const terms = await acknowledge(d, 'marketplace');
  const response = await d.adminFetch('/api/v1/mcp-servers', {
    method: 'POST',
    body: { ...update, ...terms },
  });
  assert.equal(response.status, 500);
  const after = await readCatalog(d.services);
  assert.deepEqual(after, before);
  const [last] = await d.services.audit.list({ area: 'integrations' });
  assert.equal(last.action, 'mcp-server.failure');
});
