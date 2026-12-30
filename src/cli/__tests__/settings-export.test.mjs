import assert from 'node:assert/strict';
import { it } from 'node:test';

import { applySeed } from '#config/seed.mjs';
import { may } from '#services/permissions.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestServices } from '#test/services.mjs';

import { createApiServices } from '../api-services.mjs';
import { createClient } from '../client.mjs';
import { exportSeed, parseSeedDocument } from '../settings-export.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Client } from '../types.d.ts' */

/**
 * A client that answers what an export reads from the services.
 *
 * @param {Services} services - The instance
 * @returns {Client} The client
 */
const clientOf = services =>
  /** @type {any} */ ({
    get: async (
      /** @type {string} */ path,
      /** @type {{includeLegacyCi?:boolean}} */ query = {}
    ) => {
      if (path === '/settings') {
        return { sections: {} };
      }

      const key = /** @type {'projects' | 'people' | 'accounts'} */ (
        path.slice(1)
      );
      if (key === 'projects') {
        const projects = await services.projects.list(query);
        return { projects };
      }
      const rows = await services[key].list();
      return { [key]: rows };
    },
  });

it('exports people in groups so that the file imports anywhere, and says what it leaves out', async () => {
  await using here = await createTestServices();
  await using elsewhere = await createTestServices();
  const { groups, people, projects } = here.services;

  for (const name of ['api', 'web', 'gone']) {
    await projects.create({
      name,
      sourceKind: 'git',
      source: `https://example.com/${name}.git`,
    });
  }

  await people.create({ name: 'Alice', roles: ['owner'] });
  await groups.create({ name: 'Ops', permissions: ['approve'] });
  await people.create({
    name: 'Bob',
    groups: [{ group: 'triage', projects: ['web', 'gone'] }],
  });
  await people.create({
    name: 'Mia',
    groups: [
      { group: 'read', projects: null },
      { group: 'Ops', projects: ['web'] },
    ],
  });
  await people.create({ name: 'Off', groups: [] });
  await people.create({
    name: 'Zoe',
    permissions: { actions: ['ask'], projects: ['web', 'gone'] },
  });
  const gone = await projects.get('gone');
  await projects.remove(gone.id);
  /** @type {string[]} */
  const warnings = [];
  const document = await exportSeed(clientOf(here.services), {
    warn: text => warnings.push(text),
  });
  const seed = parseSeedDocument(document);
  assert.deepEqual(
    warnings.map(text => text.split(' ')[0]),
    ['Bob', 'Mia', 'Off']
  );

  const report = await applySeed({ services: elsewhere.services, seed });
  assert.deepEqual(report.people, ['Alice', 'Bob', 'Mia', 'Off', 'Zoe']);
  const bob = await elsewhere.services.people.get('Bob');
  const web = await elsewhere.services.projects.get('web');
  const api = await elsewhere.services.projects.get('api');
  assert.ok(may(bob, 'request', { project: web }));
  assert.ok(!may(bob, 'request', { project: api }));

  // Where the groups are, the same file changes nobody's.
  const before = await people.list();
  await applySeed({ services: here.services, seed, force: true });
  const after = await people.list();
  assert.deepEqual(after.slice(0, 4), before.slice(0, 4));
});

it('exports the projects a person is limited to by name, without deleted ones', async () => {
  await using here = await createTestServices();
  await using elsewhere = await createTestServices();
  const { people, projects } = here.services;

  for (const name of ['api', 'web', 'gone']) {
    await projects.create({
      name,
      sourceKind: 'git',
      source: `https://example.com/${name}.git`,
    });
  }

  const api = await projects.get('api');
  await people.create({
    name: 'Zoe',
    permissions: { actions: ['ask'], projects: [api.id, 'web', 'gone'] },
  });
  const gone = await projects.get('gone');
  await projects.remove(gone.id);
  const document = await exportSeed(clientOf(here.services), {});
  const seed = parseSeedDocument(document);

  await applySeed({ services: elsewhere.services, seed });
  const zoe = await elsewhere.services.people.get('Zoe');
  assert.deepEqual(zoe.permissions?.projects, ['api', 'web']);
});

for (const scenario of [
  'old bootstrap seed',
  'old CLI seed',
  'current export to fresh CLI import',
  'current export to forced CLI import',
]) {
  it(`round-trips legacy check selection through ${scenario}`, async () => {
    const original = {
      name: 'legacy',
      sourceKind: /** @type {const} */ ('git'),
      source: 'https://example.test/legacy.git',
    };
    const providerOverrides = {
      codex: 'project-model',
      checkSelection: { enabled: false },
    };
    let document = {
      settings: {},
      projects: [{ ...original, providerOverrides }],
      people: [],
      accounts: [],
    };
    if (scenario.startsWith('current export')) {
      await using source = await createTestServices();
      const { id } = await source.services.projects.create(original);
      await source.store.run(
        'UPDATE projects SET provider_overrides=? WHERE id=?',
        [JSON.stringify(providerOverrides), id]
      );
      const exported = await exportSeed(clientOf(source.services), {});
      document = /** @type {typeof document} */ (exported);
    }
    const seed = parseSeedDocument(document);
    const force = scenario.includes('forced');
    if (scenario === 'old bootstrap seed') {
      await using destination = await createTestServices();
      await applySeed({ services: destination.services, seed });
      const [restored] = await destination.services.projects.list({
        includeLegacyCi: true,
      });
      assert.deepEqual(restored.providerOverrides, providerOverrides);
      return;
    }
    await using destination = await startTestDaemon({
      modules: routeModules(),
    });
    const client = createClient({ kind: 'socket', socket: destination.socket });
    await assert.rejects(
      client.post('/projects', { ...original, providerOverrides }),
      /Invalid project policy/
    );
    if (force) {
      const project = await client.post('/projects', original);
      await assert.rejects(
        client.patch(`/projects/${project.id}`, { providerOverrides }),
        /Invalid project policy/
      );
    }
    const result = await applySeed({
      services: createApiServices(client),
      seed,
      force,
    });
    assert.deepEqual(result.projects, ['legacy']);
    const {
      projects: [restored],
    } = await client.get('/projects', { includeLegacyCi: true });
    assert.deepEqual(restored.providerOverrides, providerOverrides);
    const editable = await client.get('/projects/legacy');
    assert.deepEqual(editable.providerOverrides, { codex: 'project-model' });
    const [audit] = await destination.services.audit.list({
      action: force ? 'project.update' : 'project.create',
      limit: 1,
    });
    assert.equal(audit.target, restored.id);
    assert.deepEqual(audit.data.providerOverrides, { codex: 'project-model' });
  });
}
