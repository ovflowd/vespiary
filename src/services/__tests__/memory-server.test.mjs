import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createLogger } from '#core/logger.mjs';
import {
  createModelServer,
  requiresServerOwner,
  OWN_NAME,
  runAsOtherUser,
  useOwnName,
} from '#test/model-server.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { Services } from '#services/types.d.ts' */

const admin = /** @type {const} */ ({
  actor: 'cli',
  role: 'admin',
  via: 'socket',
});

/**
 * Everything that ranks notes: a note is saved, a private message arrives, a
 * job starts, an owner previews a retrieval and a job ends.
 *
 * @param {Services} services - The services
 * @returns {Promise<{ text: string, context: string }>}
 */
const useMemories = async services => {
  const project = await createProject(services);
  const person = await services.people.create({ name: 'Anna' });
  await services.settings.update('swarm', {
    memorySuggestionModels: { [project.id]: 'nomic-embed-text:v1.5' },
  });
  await memoryCommand(
    services,
    { ...admin, via: 'web', personId: person.id },
    { action: 'create', scope: 'person', title: 'Private', body: 'orchid' }
  );
  await memoryCommand(services, admin, {
    action: 'create',
    scope: 'project',
    projectId: project.id,
    title: 'Release',
    body: 'the orchid ships in May',
  });
  const text = await services.memories.chat(person.id, 'orchid, privately');
  await services.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'water the orchid' },
    { by: 'cli' }
  );
  const job = await services.queue.lease({ nodeId: 'node' });
  assert.ok(job);
  const context = await services.memories.context(job);
  await memoryCommand(services, admin, {
    action: 'retrieve',
    projectId: project.id,
    body: 'orchid preview',
  });
  await services.queue.complete(job.id, job.leaseToken, {
    resultText: 'orchid done',
  });

  return { text, context };
};

useOwnName();

it(
  "sends no memory, message, prompt or result to another user's model server, and still finds notes by words",
  { skip: requiresServerOwner() },
  async t => {
    await using server = await createModelServer();
    const log = createLogger({ level: 'silent' });
    const warn = t.mock.method(log, 'warn');
    await using test = await createTestServices({ log });
    await test.services.settings.update('providers', {
      ollama: { url: server.url },
    });
    runAsOtherUser(t);
    const { text, context } = await useMemories(test.services);
    // A finished job's result goes to the model for suggestions afterwards.
    await waitUntil(
      () =>
        warn.mock.calls.some(call =>
          call.arguments.includes('Memory suggestions unavailable')
        ),
      { what: 'the suggestions to give up' }
    );

    assert.match(text, /orchid/);
    assert.match(context, /ships in May/);
    assert.deepEqual(server.requests, []);
    const reasons = JSON.stringify(warn.mock.calls.map(call => call.arguments));
    assert.match(
      reasons,
      new RegExp(`${OWN_NAME} \\(uid ${userInfo().uid}\\) runs`)
    );
    assert.match(reasons, /providers\.ollama\.serverUser/);
  }
);

it(
  "ranks with the daemon user's own model server without a setting, and with one the settings name",
  { skip: requiresServerOwner() },
  async t => {
    await using server = await createModelServer();
    for (const serverUser of [undefined, OWN_NAME]) {
      await using test = await createTestServices();
      await test.services.settings.update('providers', {
        ollama: { url: server.url, serverUser },
      });
      const other = serverUser ? runAsOtherUser(t) : null;
      server.requests.length = 0;
      await useMemories(test.services);
      other?.restore();

      const embedded = server.requests.filter(({ path }) =>
        path.endsWith('/embed')
      );
      assert.match(JSON.stringify(embedded), /water the orchid/);
    }
  }
);
