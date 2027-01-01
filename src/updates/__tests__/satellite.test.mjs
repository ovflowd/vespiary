import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { SYSTEM_PACKAGES_TARGET, SYSTEM_UPDATE_FILES } from '../constants.mjs';
import { createUpdatesModule } from '../index.mjs';
import { UpdatesRunner } from '../runner.mjs';
import { deleteRequest, getReport, getRequest, saveReport } from '../state.mjs';
import { HELPER_PROTOCOL } from '../system-helper.mjs';
import { requestPath } from '../system-updates.mjs';
import { debianHost, fakeSystem, tmuxPolicy } from './fake-system.mjs';

/** @import { FakeSystem } from './fake-system.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const NODE_ID = 'n_satellitec';

describe('updates on a satellite', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let local;
  /** @type {any} */
  let ctx;
  /** @type {FakeSystem} */
  const host = { ...debianHost(), installedVersion: '2.0.0' };
  const deps = fakeSystem(host);
  const runner = new UpdatesRunner(deps);

  before(async () => {
    primary = await startTestDaemon({
      modules: [
        createClusterModule(),
        createUpdatesModule({ deps: fakeSystem(), scanIntervalMs: 0 }),
      ],
    });
    const { token } = await primary.services.tokens.create({
      label: 'sat',
      role: 'node',
    });
    await createRemoteQueueClient({ primaryUrl: primary.url, token }).join({
      nodeId: NODE_ID,
      name: 'sat',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    local = await createTestServices({ nodeId: NODE_ID });
    await local.services.nodes.register({
      id: NODE_ID,
      name: 'sat',
      role: 'satellite',
      version: VERSION,
    });
    ctx = {
      config: {
        cluster: {
          mode: 'satellite',
          primaryUrl: primary.url,
          nodeToken: token,
        },
      },
      services: local.services,
      nodeId: NODE_ID,
      clock: local.clock,
      log: createLogger({ level: 'silent' }),
      paths: local.paths,
      isLeader: () => false,
    };
  });

  after(async () => {
    await local.cleanup();
    await primary.stop();
  });

  it('syncs a full report with Debian tmux versions to the primary', async () => {
    const tmux = new UpdatesRunner(
      fakeSystem({
        ...host,
        bins: { ...host.bins, tmux: '/usr/bin/tmux' },
        commands: { ...host.commands, ...tmuxPolicy },
      })
    );
    await tmux.scan(ctx, false);
    await tmux.sync(ctx);
    const report = await getReport(primary.services, NODE_ID);
    const item = report?.items.find(entry => entry.id === 'system:tmux');
    assert.equal(item?.installed, '3.3a-3');
    assert.equal(item.latest, '3.3a-3+deb12u1');
  });

  it('reports to the primary, takes its request, installs and has the primary close it', async () => {
    await runner.scan(ctx, false);
    await runner.sync(ctx);
    const apply = await primary.adminFetch('/api/v1/updates/apply', {
      method: 'POST',
      body: { node: NODE_ID, target: 'agent:claude', confirm: 'agent:claude' },
    });
    assert.equal(apply.status, 202);
    const { request } = await apply.json();
    assert.equal(request.version, '2.0.0');

    await runner.sync(ctx);
    const taken = await getRequest(local.services, NODE_ID);
    assert.equal(taken?.id, request.id);

    await runner.tick(ctx);
    assert.equal(deps.installs.length, 1);
    const done = await getRequest(local.services, NODE_ID);
    assert.equal(done, null);
    const report = await getReport(local.services, NODE_ID);
    assert.equal(report?.last?.requestId, request.id);
    assert.equal(report?.last?.ok, true);

    await runner.sync(ctx);
    const closed = await getRequest(primary.services, NODE_ID);
    assert.equal(closed, null);
    const node = await primary.services.nodes.get(NODE_ID);
    assert.equal(node.draining, false, 'the primary undrains it');
    const audits = await primary.services.audit.list({
      action: 'updates.applied',
    });
    assert.equal(audits.length, 1);

    await runner.sync(ctx);
    const again = await getRequest(local.services, NODE_ID);
    assert.equal(again, null, 'a finished request is not taken again');
  });
  /**
   * Asks the primary to update the satellite's Claude Code and has the
   * satellite take the request, its node drained on both sides.
   *
   * @returns {Promise<string>} The request id
   */
  const applyAndTake = async () => {
    const apply = await primary.adminFetch('/api/v1/updates/apply', {
      method: 'POST',
      body: { node: NODE_ID, target: 'agent:claude', confirm: 'agent:claude' },
    });
    assert.equal(apply.status, 202);
    const { request } = await apply.json();
    await runner.sync(ctx);
    const taken = await getRequest(local.services, NODE_ID);
    assert.equal(taken?.id, request.id);
    await local.services.nodes.setDraining(NODE_ID, true, { by: 'primary' });
    return request.id;
  };

  /**
   * Cancels the satellite's update on the primary.
   *
   * @returns {Promise<Response>} The response
   */
  const cancelOnPrimary = () =>
    primary.adminFetch(`/api/v1/updates/requests/${NODE_ID}`, {
      method: 'DELETE',
    });

  /**
   * Audit entries on the primary for the satellite's Claude Code.
   *
   * @param {string} action - The action
   * @returns {Promise<any[]>} The entries
   */
  const auditsOf = async action => {
    const entries = await primary.services.audit.list({ action });
    return entries.filter(entry => entry.target === `${NODE_ID}:agent:claude`);
  };

  it('keeps a cancelled request drained until the satellite lets go of it', async () => {
    const installs = deps.installs.length;
    const earlier = await auditsOf('updates.cancel');
    const id = await applyAndTake();

    const cancel = await cancelOnPrimary();
    assert.equal(cancel.status, 202);
    const answer = await cancel.json();
    assert.deepEqual(answer, { cancelling: true });
    const listed = await primary.adminFetch('/api/v1/updates');
    const { nodes } = await listed.json();
    const row = nodes.find((/** @type {any} */ node) => node.id === NODE_ID);
    assert.equal(row.request.cancelling, true);
    const held = await primary.services.nodes.get(NODE_ID);
    assert.equal(held.draining, true, 'not undrained before the satellite');
    const none = await auditsOf('updates.cancel');
    assert.equal(none.length, earlier.length, 'not closed yet');
    const asked = await auditsOf('updates.cancel.request');
    assert.equal(asked.length, 1, 'the cancel itself is audited at once');
    assert.equal(asked.at(0)?.data?.requestId, id);

    await runner.sync(ctx);
    const dropped = await getRequest(local.services, NODE_ID);
    assert.equal(dropped, null, 'the satellite lets go');
    const still = await getRequest(primary.services, NODE_ID);
    assert.equal(still?.id, id, 'that sync still showed it held');

    await runner.tick(ctx);
    assert.equal(deps.installs.length, installs, 'nothing installs');
    await runner.sync(ctx);
    const closed = await getRequest(primary.services, NODE_ID);
    assert.equal(closed, null);
    const node = await primary.services.nodes.get(NODE_ID);
    assert.equal(node.draining, false);
    const cancels = await auditsOf('updates.cancel');
    assert.equal(cancels.length, earlier.length + 1);
    await local.services.nodes.setDraining(NODE_ID, false, { by: 'primary' });
  });

  it('audits the install of a satellite that ran before the cancel reached it', async () => {
    const installs = deps.installs.length;
    const applied = await auditsOf('updates.applied');
    await applyAndTake();

    const cancel = await cancelOnPrimary();
    assert.equal(cancel.status, 202);
    await runner.tick(ctx);
    assert.equal(deps.installs.length, installs + 1, 'it had not heard yet');
    const held = await primary.services.nodes.get(NODE_ID);
    assert.equal(held.draining, true, 'drained all through the install');

    await runner.sync(ctx);
    const closed = await getRequest(primary.services, NODE_ID);
    assert.equal(closed, null);
    const entries = await auditsOf('updates.applied');
    assert.equal(entries.length, applied.length + 1);
    const node = await primary.services.nodes.get(NODE_ID);
    assert.equal(node.draining, false);
    await local.services.nodes.setDraining(NODE_ID, false, { by: 'primary' });
  });

  it('audits once an outcome for a request the primary no longer holds', async () => {
    const applied = await auditsOf('updates.applied');
    await applyAndTake();
    await deleteRequest(primary.services, NODE_ID);

    await runner.tick(ctx);
    await runner.sync(ctx);
    await runner.sync(ctx);
    const entries = await auditsOf('updates.applied');
    assert.equal(entries.length, applied.length + 1, 'audited once');
    assert.equal(entries.at(0)?.data?.late, true);
    await primary.services.nodes.setDraining(NODE_ID, false, { by: 'test' });
    await local.services.nodes.setDraining(NODE_ID, false, { by: 'primary' });
  });

  it('installs only while the primary has it drained, not on its own stale flag', async () => {
    const installs = deps.installs.length;
    await applyAndTake();
    const refused = await primary.adminFetch(
      `/api/v1/nodes/${NODE_ID}/undrain`,
      { method: 'POST' }
    );
    assert.equal(refused.status, 409, 'no undrain while an update is pending');
    const still = await primary.services.nodes.get(NODE_ID);
    assert.equal(still.draining, true);

    // As between two heartbeats: undrained on the primary, not yet here.
    await primary.services.nodes.setDraining(NODE_ID, false, { by: 'owner' });
    await runner.tick(ctx);
    assert.equal(deps.installs.length, installs, 'nothing installs');
    const waiting = await getRequest(local.services, NODE_ID);
    assert.equal(waiting?.state, 'draining');

    await primary.services.nodes.setDraining(NODE_ID, true, { by: 'owner' });
    await runner.tick(ctx);
    assert.equal(deps.installs.length, installs + 1);
    await runner.sync(ctx);
    const closed = await getRequest(primary.services, NODE_ID);
    assert.equal(closed, null);
    const allowed = await primary.adminFetch(
      `/api/v1/nodes/${NODE_ID}/undrain`,
      { method: 'POST' }
    );
    assert.equal(allowed.status, 200, 'undrains once it closed');
    await local.services.nodes.setDraining(NODE_ID, false, { by: 'primary' });
  });

  it('runs on a satellite daemon, which refuses requests made to it directly', async () => {
    const { token } = await primary.services.tokens.create({
      label: 'sat-daemon',
      role: 'node',
    });
    const satDeps = fakeSystem({ ...debianHost(), installedVersion: '2.0.0' });
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: token,
        VESPIARY_NODE_NAME: 'sat-daemon',
      },
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
        createUpdatesModule({
          deps: satDeps,
          scanIntervalMs: 3_600_000,
          firstScanDelayMs: 0,
          tickMs: 20,
          syncMs: 50,
        }),
      ],
    });
    const nodeId = satellite.daemon.ctx.nodeId;
    await waitUntil(async () => {
      const report = await getReport(primary.services, nodeId);
      return report !== null;
    });

    const direct = await satellite.adminFetch('/api/v1/updates/apply', {
      method: 'POST',
      body: { target: 'agent:claude', confirm: 'agent:claude' },
    });
    assert.equal(direct.status, 409);
    const refused = await direct.json();
    assert.match(refused.error.message, /takes updates from its primary/);
    const cancel = await satellite.adminFetch(
      `/api/v1/updates/requests/${nodeId}`,
      { method: 'DELETE' }
    );
    assert.equal(cancel.status, 409);
    const check = await satellite.adminFetch('/api/v1/updates/check', {
      method: 'POST',
      body: { node: 'n_other' },
    });
    assert.equal(check.status, 409, 'checks of other nodes go to the primary');

    const apply = await primary.adminFetch('/api/v1/updates/apply', {
      method: 'POST',
      body: { node: nodeId, target: 'agent:claude', confirm: 'agent:claude' },
    });
    assert.equal(apply.status, 202);
    await waitUntil(async () => {
      const pending = await getRequest(primary.services, nodeId);
      return pending === null;
    });
    assert.equal(satDeps.installs.length, 1);
    const node = await primary.services.nodes.get(nodeId);
    assert.equal(node.draining, false, 'the primary undrains it');
    const audits = await primary.services.audit.list({
      action: 'updates.applied',
    });
    const applied = audits.find(
      entry => entry.target === `${nodeId}:agent:claude`
    );
    assert.equal(applied?.data?.ok, true);
  });
  it('hands a system upgrade to the satellite only once it is approved, which runs its own helper', async () => {
    host.existing = [SYSTEM_UPDATE_FILES.unit];
    host.files = {
      [SYSTEM_UPDATE_FILES.config]: JSON.stringify({
        version: HELPER_PROTOCOL,
        user: 'vespiary',
        uid: 1000,
        request: requestPath(ctx.paths.home),
        result: SYSTEM_UPDATE_FILES.result,
      }),
    };
    host.onStart = (_path, text) => {
      const sent = JSON.parse(text);
      /** @type {Record<string, string>} */ (host.files)[
        SYSTEM_UPDATE_FILES.result
      ] = JSON.stringify({
        version: HELPER_PROTOCOL,
        id: sent.id,
        ok: true,
        startedAt: 1,
        finishedAt: 2,
        packages: [{ name: 'git', from: '1', to: '2' }],
        skipped: [],
      });
    };
    await runner.scan(ctx, false);
    await runner.sync(ctx);

    // What a satellite reports is checked before an approval names it.
    const honest = await getReport(primary.services, NODE_ID);
    assert.ok(honest?.system);
    await saveReport(primary.services, {
      ...honest,
      system: {
        ...honest.system,
        packages: [{ name: 'docker.io', installed: '1', candidate: '2' }],
      },
    });
    const forged = await primary.adminFetch('/api/v1/updates/apply', {
      method: 'POST',
      body: {
        node: NODE_ID,
        target: SYSTEM_PACKAGES_TARGET,
        confirm: SYSTEM_PACKAGES_TARGET,
      },
    });
    assert.equal(forged.status, 409);
    const { error } = await forged.json();
    assert.match(
      error.message,
      /docker.io is not a package Vespiary may upgrade/
    );
    await saveReport(primary.services, honest);

    const apply = await primary.adminFetch('/api/v1/updates/apply', {
      method: 'POST',
      body: {
        node: NODE_ID,
        target: SYSTEM_PACKAGES_TARGET,
        confirm: SYSTEM_PACKAGES_TARGET,
        mode: 'after-drain',
      },
    });
    assert.equal(apply.status, 202);
    const { request } = await apply.json();
    assert.equal(request.state, 'approval');

    await runner.sync(ctx);
    const early = await getRequest(local.services, NODE_ID);
    assert.equal(early, null, 'nothing is handed over before the approval');

    await primary.services.approvals.decide(request.approval.ref, {
      approve: true,
      by: 'owner',
      via: 'socket',
      roles: ['owner'],
    });
    await runner.sync(ctx);
    const taken = await getRequest(local.services, NODE_ID);
    assert.equal(taken?.id, request.id);
    assert.deepEqual(
      taken?.packages?.map(entry => entry.name),
      ['git']
    );
    const drained = await primary.services.nodes.get(NODE_ID);
    assert.equal(drained.draining, true, 'the primary drains it once approved');

    await runner.tick(ctx);
    assert.equal(deps.started.length, 1);
    await runner.sync(ctx);
    const closed = await getRequest(primary.services, NODE_ID);
    assert.equal(closed, null);
    const node = await primary.services.nodes.get(NODE_ID);
    assert.equal(node.draining, false);
    const report = await getReport(primary.services, NODE_ID);
    assert.equal(report?.last?.ok, true);
    assert.equal(report?.system?.lastRun?.id, request.id);
  });
});
