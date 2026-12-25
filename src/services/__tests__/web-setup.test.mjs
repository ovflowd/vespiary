import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

it('reads setup progress even when the stored skipped steps are corrupt', async () => {
  await using t = await createTestServices();
  await t.store.run(
    'INSERT INTO setup_state (id,completed,wizard_step,wizard_skipped) VALUES (1,1,?,?)',
    ['project', '[']
  );
  const wizard = await t.services.webSessions.wizardState();
  assert.deepEqual(wizard, {
    step: 'project',
    skipped: [],
    completedAt: null,
    completedBy: null,
  });
});
