import assert from 'node:assert/strict';
import { it } from 'node:test';

import { applySeed } from '#config/seed.mjs';
import { may } from '#services/permissions.mjs';
import { createTestServices } from '#test/services.mjs';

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
    get: async (/** @type {string} */ path) => {
      if (path === '/settings') {
        return { sections: {} };
      }

      const key = /** @type {'projects' | 'people' | 'accounts'} */ (
        path.slice(1)
      );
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
