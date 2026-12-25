import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { changeCatalog, readCatalog } from '../catalog/index.mjs';
import { bundledSkills, registryPage } from '../catalog/market-sources.mjs';

it('rechecks the bundled signature and preserves pins when discovery is disabled', async t => {
  const fixture = await createTestServices();
  t.after(() => fixture.cleanup());
  const { services } = fixture;
  const [pin] = bundledSkills().items;
  assert.equal(pin.status, 'verified');
  const action = /** @type {const} */ ({
    action: 'install',
    name: pin.name,
    checksum: pin.checksum,
    hub: 'vespiary',
  });
  await changeCatalog(services, action);
  await changeCatalog(services, {
    action: 'source',
    name: 'vespiary',
    enabled: false,
  });
  await assert.rejects(changeCatalog(services, action), /Refresh/);
  const saved = await readCatalog(services);
  assert.equal(saved?.skills[pin.name].approved, true);
  assert.equal(saved?.history?.length, 1);
});

it('treats registry packages as metadata and drops malformed entries', async t => {
  const server = {
    name: 'org.example/files',
    description: 'Files',
    version: '1',
  };
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      servers: [{ server: { ...server, command: 'untrusted' } }, {}],
    })
  );
  const entries = await registryPage();
  assert.deepEqual(entries, [server]);
});
