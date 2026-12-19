import assert from 'node:assert/strict';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createMcpModule } from '../index.mjs';
import { connect, ok } from './fixtures/client.mjs';

it('delivers personal context only to the assigned orchestrator for a direct message', async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  const s = d.services;
  const person = await s.people.create({ name: 'Sam' });
  const token = await s.tokens.create({
    label: 'orchestrator',
    role: 'orchestrator',
  });
  const client = await connect(d.url, token.token);
  t.after(async () => {
    await client.close();
    await d.stop();
  });
  await s.memories.execute(
    {
      actor: 'Sam',
      via: 'web',
      admin: false,
      projects: null,
      person: person.id,
    },
    {
      scope: 'person',
      action: 'create',
      title: 'Language',
      body: 'Prefer Spanish',
    }
  );
  const request = {
    text: 'Help',
    source: /** @type {const} */ ('chat'),
    personId: person.id,
    fromLabel: 'Sam',
  };
  await s.requests.post({ ...request, chatKind: 'group' });
  const dm = await s.requests.post({ ...request, chatKind: 'dm' });
  const before = await ok(client, 'list_requests');
  assert.doesNotMatch(before.text, /Prefer Spanish/);
  await s.memories.grant(token.id);
  const after = await ok(client, 'list_requests');
  assert.equal(after.text.split('Prefer Spanish').length, 2);
  assert.doesNotMatch(JSON.stringify(after.data), /Prefer Spanish/);
  const stored = await s.requests.get(dm.id);
  assert.doesNotMatch(JSON.stringify(stored), /Prefer Spanish/);
});
