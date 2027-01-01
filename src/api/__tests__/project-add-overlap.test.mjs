import assert from 'node:assert/strict';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { gather } from '#test/gather.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

const ORIGIN = 'https://hive.example';
const SPELLINGS = [
  'https://git.example.test/Acme/app.git',
  'git@git.example.test:acme/app',
];

for (const driver of DRIVERS) {
  it(`${driver} takes one of two projects a manager adds on one repository at once`, async t => {
    await using schema = await (driver === 'postgres' && PG_URL
      ? createTestSchema(PG_URL)
      : null);
    await using d = await startTestDaemon({
      modules: routeModules(),
      env: schema ? { VESPIARY_STORE_URL: schema.url } : {},
    });
    const { people, projects, settings } = d.services;
    await settings.update('dashboard', { origins: [ORIGIN] });
    await people.create({ name: 'Olga', roles: ['owner'] });
    const { id } = await people.create({
      name: 'Max',
      groups: [{ group: 'admin', projects: null }],
    });
    const { headers } = await testSession(d.services, {
      credentialId: 'max',
      personId: id,
      userLabel: 'desk',
    });
    gather(t, projects, 'create');

    const answers = await Promise.all(
      SPELLINGS.map((source, at) =>
        d.httpFetch('/api/v1/projects', {
          method: 'POST',
          headers: {
            ...headers,
            origin: ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: `app-${at}`,
            sourceKind: 'git',
            source,
          }),
        })
      )
    );

    const statuses = answers.map(answer => answer.status);
    assert.deepEqual(statuses.toSorted(), [201, 409]);
    const stored = await projects.list();
    assert.equal(stored.length, 1);
  });
}
