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
} from '#services/catalog/index.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { acknowledge } from '#test/terms.mjs';
import { mergeActivity } from '#web/pages/integrations/activity.mjs';
import {
  actionFor,
  listings,
  removalFor,
  starters,
} from '#web/pages/integrations/listings.mjs';

/** @import {TestDaemon} from '#test/types.d.ts' */

/** @import {Action, Server} from '#services/catalog/hub-index.mjs' */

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

/**
 * @param {TestDaemon} d - Owner socket
 * @param {string} version - Next publication
 * @returns {Promise<Extract<Action, { action: 'install' }>>}
 * The action pinned to the new publication's checksum.
 */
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

/**
 * @param {TestDaemon} d - Owner opening the installed server in a tab
 * @returns {Promise<Extract<Action, { action: 'save' }> & { server: Extract<Server, { transport: 'stdio' }> }>}
 * The edit draft pinned to the installed revision.
 */
async function openServer(d) {
  const catalog = await readCatalog(d.services);
  const item = listings(catalog).find(row => row.name === name && row.entry);
  const action = actionFor(item);
  assert.ok('server' in action);
  return action;
}

for (const action of ['install', 'remove']) {
  it(`rejects a stale version 1 ${action} after version 2 is approved`, async t => {
    await using d = await startTestDaemon();
    await apply(d, { action: 'hub', hub: { name: 'docs', url: d.home } });
    const versions = ['1', '2'].map(version => {
      const declaration = { ...server, version };
      return {
        server: declaration,
        checksum: hash('sha256', canonical(declaration)),
      };
    });
    await writeFile(join(d.home, 'index.json'), JSON.stringify(versions));
    await apply(d, { action: 'refresh', name: 'docs' });

    /**
     * Get the action shown for this version at the time of review.
     * @param {number} index - Publication index
     * @returns {Promise<Extract<Action, { action: 'install' | 'scope' }>>}
     */
    const review = async index => {
      const catalog = await readCatalog(d.services);
      return actionFor(
        listings(catalog).find(row => row.checksum === versions[index].checksum)
      );
    };
    const first = await review(0);
    let stale;
    if (action === 'install') {
      stale = { ...first, projects: { A: true } };
    } else {
      await apply(d, first);
      const installed = await readCatalog(d.services);
      stale = removalFor(listings(installed).find(row => row.entry));
      assert.equal(stale.reviewedRevision, installed?.servers[name].revision);
    }
    const second = await review(1);
    await apply(d, { ...second, global: true });
    if (action === 'remove') {
      const edit = await openServer(d);
      edit.server.args = ['custom'];
      await apply(d, edit);
    }
    const current = await readCatalog(d.services);
    assert.ok(current);
    await d.services.approvals.decide(current.servers[name].approvalId, {
      approve: true,
      by: 'owner',
      via: 'cli',
      roles: ['owner'],
    });
    const approved = await readCatalog(d.services);
    assert.ok(approved?.servers[name].approved);
    assert.equal(approved.servers[name].server.version, '2');
    assert.equal(approved.servers[name].server.global, true);
    const create = t.mock.method(d.services.approvals, 'create');
    let terms = {};
    if (action === 'install') {
      terms = await acknowledge(d, 'marketplace');
    }
    if (action === 'remove') {
      const unbound = await d.adminFetch('/api/v1/mcp-servers', {
        method: 'POST',
        body: { action, name, kind: 'servers' },
      });
      assert.equal(unbound.status, 409);
    }
    const response = await d.adminFetch('/api/v1/mcp-servers', {
      method: 'POST',
      body: { ...stale, ...terms },
    });
    assert.equal(response.status, 409);
    assert.equal(create.mock.callCount(), 0);
    const after = await readCatalog(d.services);
    assert.deepEqual(after, approved);
  });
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
  const { reviewedRevision } = await openServer(d);
  await apply(d, { action: 'remove', kind: 'servers', name, reviewedRevision });
  await install(d);
  const draft = await openServer(d);
  await apply(d, { ...draft, server: { ...server, policy: 'once' } });
  const update = await publish(d, '2');
  await apply(d, update);
  /**
   * Read the same joined timeline as the dashboard.
   * @returns {Promise<ReturnType<typeof mergeActivity>>}
   */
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
      isolated: false,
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

it('records a return to a newer version as an update', async () => {
  await using d = await startTestDaemon();
  await install(d);
  for (const version of ['2', '1', '2']) {
    const pin = await publish(d, version);
    await apply(d, pin);
  }
  const audits = await d.services.audit.list({ action: 'mcp-server.install' });
  assert.equal(audits.filter(row => row.data.rollback).length, 1);
  for (const row of audits) {
    assert.equal(row.data.rollback, row.data.before === '2');
  }
});

it('updates a pre-metadata installation using the scope selected on main', async () => {
  await using d = await startTestDaemon();
  const scoped = server;
  await apply(d, { action: 'hub', hub: { name: 'docs', url: d.home } });
  const checksum = hash('sha256', canonical(scoped));
  await writeFile(
    join(d.home, 'index.json'),
    JSON.stringify([{ server: scoped, checksum }])
  );
  await apply(d, { action: 'refresh', name: 'docs' });
  await apply(d, {
    action: 'install',
    hub: 'docs',
    name,
    checksum,
    global: true,
    projects,
  });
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

it('keeps a legacy local replacement separate from the hub publication', async () => {
  await using d = await startTestDaemon();
  await install(d);
  const pin = await openServer(d);
  await apply(d, {
    action: 'remove',
    kind: 'servers',
    name,
    reviewedRevision: pin.reviewedRevision,
  });
  const local = server;
  await apply(d, { action: 'save', server: local });
  const legacy = await d.services.kv.get(namespace, 'catalog');
  delete legacy.servers[name].hub;
  delete legacy.servers[name].checksum;
  await d.services.kv.set(namespace, 'catalog', legacy);

  const catalog = await readCatalog(d.services);
  const items = listings(catalog).filter(item => item.name === name);
  const installed = items.find(item => item.entry);
  const publication = items.find(item => !item.entry);
  assert.equal(installed?.hub, '');
  assert.equal(installed?.checksum, undefined);
  assert.deepEqual(installed?.entry.server, local);
  assert.equal(publication?.checksum, legacy.history[0].checksum);
  assert.equal(actionFor(publication).action, 'install');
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
