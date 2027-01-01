import assert from 'node:assert/strict';
import { it } from 'node:test';

import { observe } from '#git/branches/ownership.mjs';
import { approved, finish, head, next, setup } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  it(`ends an approval when a branch moved, also with another look meanwhile (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { clock, services } = t;
    const { jobs, kv, projects, reviews } = services;
    const root = await setup(t);
    await reviews.tick();
    await finish(t, approved);
    await reviews.tick();
    const project = await projects.get('demo');
    await kv.set(
      'git-created',
      JSON.stringify([project.id, project.source, 'topic']),
      { commit: head, pushedAt: clock.now(), observedAt: Date.now() }
    );
    const earlier = clock.advance(1);
    const askedAt = clock.advance(1);
    const look = { maxMinutes: 60 };
    await observe(services, project, 'topic', {
      ...look,
      sha: head,
      askedAt: earlier,
    });
    const between = await jobs.get(root.id);
    assert.equal(between.autopilot?.status, 'approved');
    // Somebody pushed past Vespiary before this one was answered.
    await observe(services, project, 'topic', { ...look, sha: next, askedAt });
    const { autopilot } = await jobs.get(root.id);
    assert.equal(autopilot?.status, 'superseded');
  });
}
