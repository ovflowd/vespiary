// A file of its own: many rows written and deleted leave PostgreSQL with
// statistics that slow the tests which share a schema with these.
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { rowsOf, saveResults } from '../check-rows.mjs';

for (const driver of DRIVERS) {
  it(`takes the same rows from two writers at once, in any order (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await createProject(t.services);
    const source = {
      project: project.id,
      run: 'r',
      job: null,
      node: 'local',
      sha: 'a'.repeat(40),
      branch: 'main',
      event: '',
      landed: true,
      at: 1,
    };
    const rows = rowsOf(
      source,
      Array.from({ length: 1500 }, (_, i) => ({
        item: `step${i}`,
        name: 'n',
        kind: /** @type {const} */ ('local'),
        result: /** @type {const} */ ('failed'),
        durationMs: null,
        failures: null,
        tests: [],
      }))
    );
    // PostgreSQL ends one of two writers that wait for each other.
    for (let round = 0; round < 8; round++) {
      await Promise.all([
        saveResults({ store: t.store }, rows),
        saveResults({ store: t.store }, rows.toReversed()),
      ]);
      await t.store.run('DELETE FROM check_history');
    }
  });
}
