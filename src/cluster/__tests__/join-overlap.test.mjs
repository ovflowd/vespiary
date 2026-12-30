import assert from 'node:assert/strict';
import { it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { TOKEN_BINDINGS } from '#services/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { gather } from '#test/gather.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { createClusterModule } from '../index.mjs';

for (const driver of DRIVERS) {
  it(`${driver} takes one of two machines that join as one node at once`, async t => {
    await using schema = await (driver === 'postgres' && PG_URL
      ? createTestSchema(PG_URL)
      : null);
    await using d = await startTestDaemon({
      modules: [createClusterModule()],
      env: schema ? { VESPIARY_STORE_URL: schema.url } : {},
    });
    const { joinCodes, kv } = d.services;
    const codes = [];
    for (const label of ['first', 'second']) {
      const code = await joinCodes.create({ label, ttl: null });
      codes.push(code);
    }
    gather(t, joinCodes, 'bind');

    const answers = await Promise.all(
      codes.map(({ token }) =>
        d.httpFetch('/api/v1/cluster/join', {
          method: 'POST',
          token,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            nodeId: 'n_copied',
            name: 'copied',
            version: VERSION,
          }),
        })
      )
    );

    const statuses = answers.map(answer => answer.status);
    assert.deepEqual(statuses.toSorted(), [200, 409]);
    for (const [at, { id }] of codes.entries()) {
      const bound = await kv.get(TOKEN_BINDINGS, id);
      assert.equal(bound, statuses[at] === 200 ? 'n_copied' : undefined);
    }
  });
}
