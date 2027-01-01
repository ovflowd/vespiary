import assert from 'node:assert/strict';
import { it } from 'node:test';

import { inboxOf } from '#services/notifications.mjs';
import { proveAccounts } from '#test/proven.mjs';
import { createProject } from '#test/services.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { enqueueNotification } from '../outbox.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

for (const reused of [false, true]) {
  it(`drops a deleted project alert and drains the reminder (name reused: ${reused})`, async () => {
    const h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
    });
    try {
      const { services, clock, hub } = h;
      const project = await createProject(services, 'retired');
      const actor = { by: 'test' };
      const job = await services.queue.enqueue(
        { project: project.id, title: 'Private build', prompt: 'work' },
        actor
      );
      await services.queue.park(job.id, actor);
      await services.eventsLog.append('alert', {
        subject: { kind: 'job', id: job.id },
        data: { level: 'error', kind: 'ci.failed', text: 'Private CI failure' },
      });
      await hub.progress.idle();
      const [alert] = await services.kv.keys(OUTBOX_NAMESPACE);
      assert.ok(alert);
      await services.projects.remove(project.id);
      if (reused) {
        const replacement = await createProject(services, project.id);
        const reader = await services.people.update('Carol', {
          permissions: {
            actions: ['ask', 'request'],
            projects: [replacement.id],
          },
        });
        const inbox = await inboxOf(services, reader, clock.now());
        assert.ok(
          !inbox.items.some(item => item.detail === 'Private CI failure')
        );
      }
      clock.advance(1);
      await enqueueNotification(
        services,
        { text: 'Unrelated reminder', to: ['Alice'], dm: true },
        { now: clock.now() }
      );
      await hub.drainOutbox();
      const [sent] = h.sent();
      assert.equal(h.sent().length, 1);
      assert.equal(sent?.type, 'dm');
      assert.match(sent.text, /Unrelated reminder/);
      const queued = await services.kv.keys(OUTBOX_NAMESPACE);
      assert.deepEqual(queued, []);
    } finally {
      await h.stop();
    }
  });
}

for (const platform of /** @type {const} */ (['telegram', 'discord'])) {
  it(`delivers a project CI alert privately to the current audience on ${platform}`, async () => {
    const h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
      channels: [
        {
          id: 'chat',
          platform,
          group: platform === 'telegram' ? '-100123' : '100123',
          secrets: { botToken: '123:abc' },
        },
      ],
    });
    try {
      const { services, clock } = h;
      const project = await createProject(services, 'private');
      const job = await services.queue.enqueue(
        {
          project: project.id,
          title: 'Private build',
          prompt: 'Check the base',
        },
        { by: 'test' }
      );
      const allowed = await services.people.update('Carol', {
        permissions: { actions: ['ask', 'request'], projects: [project.id] },
        identities: { [platform]: ['456'] },
      });
      await proveAccounts(services, allowed.id, h.store);
      await services.people.update('Bob', {
        permissions: { actions: ['ask', 'approve'], projects: [] },
        identities: { [platform]: ['789'] },
      });
      await services.eventsLog.append('alert', {
        subject: { kind: 'job', id: job.id },
        data: {
          level: 'error',
          kind: 'ci.failed',
          text: 'Default branch is red',
        },
      });
      await h.settle();
      const messages = h.sent('chat').filter(item => item.type === 'dm');
      assert.deepEqual(
        messages.map(item => item.to),
        ['456']
      );
      assert.match(messages[0]?.text ?? '', /Default branch is red/);
      assert.ok(!h.sent('chat').some(item => item.type === 'group'));
      const before = await inboxOf(services, allowed, clock.now());
      assert.ok(
        before.items.some(
          row => row.kind === 'ci' && row.path === `/jobs/${job.id}`
        )
      );
      const revoked = await services.people.update(allowed.id, {
        permissions: { actions: ['ask'], projects: [] },
      });
      const after = await inboxOf(services, revoked, clock.now());
      assert.equal(after.count, 0);
    } finally {
      await h.stop();
    }
  });
}

it('asks only the people who can answer about a blocker', async () => {
  const h = await createHarness();
  try {
    const { services } = h;
    const project = await createProject(services, 'private');
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Private build', prompt: 'work' },
      { by: 'test' }
    );
    await services.people.update('Carol', {
      permissions: { actions: ['ask', 'request'], projects: [project.id] },
    });
    const request = await services.requests.post({
      text: 'May I deploy?',
      source: 'mcp',
      fromLabel: 'worker',
    });
    await services.eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: {
        level: 'warn',
        kind: 'request.blocker',
        requestId: request.id,
        text: 'Which branch?',
      },
    });
    await h.settle();
    const blockers = h
      .sent()
      .filter(item => 'text' in item && item.text.includes('Which branch?'));
    assert.deepEqual(
      blockers.map(item => ('to' in item ? item.to : null)),
      [PHONES.alice]
    );
  } finally {
    await h.stop();
  }
});
