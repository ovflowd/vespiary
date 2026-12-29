import assert from 'node:assert/strict';
import { it } from 'node:test';

import { by, finish, head } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

for (const alternative of [true, false]) {
  it(`reviews a queue fix with ${alternative ? 'a non-writer' : 'the default when every choice wrote'}`, async () => {
    await using t = await createTestServices();
    const { queue, reviews, settings, projects } = t.services;
    const project = await createProject(t.services);
    const model = 'gpt-5.4';
    const helper = 'gpt-5.4-mini';
    await projects.update(project.id, {
      providerOverrides: { review: { reviewer: { provider: 'codex', model } } },
    });
    await settings.update('swarm', {
      fallbacks: [`codex:${helper}`, ...(alternative ? ['codex:gpt-5.2'] : [])],
    });
    await queue.enqueue(
      {
        project: project.id,
        title: 'fix',
        prompt: 'edit',
        branch: 'topic',
        provider: 'codex',
        model,
        metadata: { mergeFix: 'j_failed' },
      },
      by
    );
    await finish(t, 'done', {
      commit: head,
      reportedModel: model,
      reportedModels: [model, helper],
    });
    await reviews.tick();
    const review = await queue.lease({ nodeId: 'node' });
    assert.equal(review?.kind, 'review');
    assert.equal(review?.model, alternative ? 'gpt-5.2' : model);
  });
}
