import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProvidersModule } from '#providers/index.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { acknowledge } from '#test/terms.mjs';
import { listings, removalFor } from '#web/pages/integrations/listings.mjs';

it('requires a single-use challenge and audits the version removed', async t => {
  const d = await startTestDaemon({ modules: [createProvidersModule()] });
  t.after(() => d.stop());
  const url = '/api/v1/mcp-servers';
  const response = await d.adminFetch(url);
  const catalog = await expectJson(response, 200);
  const [{ name, checksum, version }] = catalog.bundled.items;
  const input = { action: 'install', hub: 'vespiary', name, checksum };
  const denied = await d.adminFetch(url, { method: 'POST', body: input });
  assert.equal(denied.status, 400);
  const receipt = await acknowledge(d, 'skill');
  const options = { method: 'POST', body: { ...input, ...receipt } };
  const installed = await d.adminFetch(url, options);
  await expectJson(installed, 200);
  const replay = await d.adminFetch(url, options);
  assert.equal(replay.status, 409);
  const hidden = await d.adminFetch(url, {
    method: 'POST',
    body: { action: 'source', name: 'vespiary', enabled: false },
  });
  await expectJson(hidden, 200);
  const scope = await d.adminFetch(url, {
    method: 'POST',
    body: { ...input, action: 'scope', global: true },
  });
  await expectJson(scope, 200);
  const [changed] = await d.services.audit.list({ action: 'mcp-server.scope' });
  assert.equal(changed.data.before, version);
  assert.equal(changed.data.after, version);
  assert.equal(changed.data.rollback, false);
  const current = await d.adminFetch(url);
  const state = await expectJson(current, 200);
  const removal = removalFor(listings(state).find(row => row.entry));
  assert.deepEqual(removal, {
    action: 'remove',
    kind: 'skills',
    name,
    hub: 'vespiary',
    checksum,
  });
  for (const body of [
    { action: 'remove', kind: 'skills', name },
    { ...removal, hub: 'different' },
    { ...removal, checksum: '0'.repeat(64) },
  ]) {
    const stale = await d.adminFetch(url, { method: 'POST', body });
    assert.equal(stale.status, 409);
  }
  const removed = await d.adminFetch(url, {
    method: 'POST',
    body: removal,
  });
  await expectJson(removed, 200);
  const [entry] = await d.services.audit.list({ action: 'mcp-server.remove' });
  assert.equal(entry.data.before, version);
  const audit = await d.adminFetch('/api/v1/audit?area=integrations&limit=1');
  const page = await expectJson(audit, 200);
  assert.equal(page.entries[0].action, 'mcp-server.remove');
  assert.ok(page.next);
  const disable = await d.adminFetch(url, {
    method: 'POST',
    body: { action: 'source', name: 'ollama', enabled: false },
  });
  await expectJson(disable, 200);
  const models = await d.adminFetch('/api/v1/models/catalogue?runtime=ollama');
  const filtered = await expectJson(models, 200);
  assert.deepEqual(filtered.models, []);
});
