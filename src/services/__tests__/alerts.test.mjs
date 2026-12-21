import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

import { setup, finish, awaitRetry } from './review-fixtures.mjs';

it('keeps failed review attempts on one terminal infrastructure alert', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  await t.services.reviews.tick();
  for (const delay of [15000, 30000, 0]) {
    await finish(t, 'I cannot review this.');
    await t.services.reviews.tick();
    if (delay) {
      await awaitRetry(t, delay);
    }
  }
  await t.services.reviews.tick();
  const alerts = await t.services.eventsLog.recent({ types: ['alert'] });
  assert.equal(alerts.length, 1);
  const [incident] = alerts;
  assert.equal(incident.data.status, 'stuck');
  assert.match(
    String(incident.data.text),
    /Review infrastructure failed after two retries/
  );
  assert.equal(incident.data.cta, 'Review');
  assert.equal(incident.data.subjectTitle, work.title);
  assert.equal(Reflect.get(Object(incident.data.details), 'rounds').length, 3);
});

it('closes only the recovered node and separates new incidents', async () => {
  await using t = await createTestServices();
  const log = t.services.eventsLog;
  for (const [id, kind] of [
    ['one', 'node.stale'],
    ['two', 'node.stale'],
    ['one', 'node.recovered'],
    ['one', 'node.stale'],
  ]) {
    await log.append('alert', {
      subject: { kind: 'node', id },
      data: { kind, level: 'warn' },
    });
  }
  const events = await log.recent({ types: ['alert'] });
  assert.deepEqual(
    events.map(e => Boolean(e.data.resolved)),
    [false, false, false, true]
  );
  assert.equal(events[1].data.severity, 'success');
  assert.equal(events[0].data.dedupeKey, events[3].data.dedupeKey);
  assert.notEqual(events[0].data.dedupeKey, events[2].data.dedupeKey);
});

it('reports a high usage window once and retires it at reset', async () => {
  await using t = await createTestServices();
  const now = t.clock.now();
  for (const usedPercent of [80, 91, 92]) {
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: null,
      windows: [
        {
          kind: 'weekly',
          observedAt: now + usedPercent,
          windowMinutes: 10080,
          usedPercent,
          resetsAt: now + 1000,
        },
      ],
    });
    t.clock.advance(100);
  }
  const events = await t.services.eventsLog.recent({ types: ['alert'] });
  assert.equal(events.length, 1);
  assert.equal(events[0].data.cta, 'Open usage');
  t.clock.advance(1000);
  const [past] = await t.services.eventsLog.recent({ types: ['alert'] });
  assert.equal(past.data.resolved, true);
});

it('keeps unresolved job warnings after completion', async () => {
  await using t = await createTestServices();
  const { queue, eventsLog } = t.services;
  const project = await createProject(t.services);
  const job = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    { by: 'tester' }
  );
  for (const text of ['delivery', 'verification', 'cleanup', 'waiting']) {
    await eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: { kind: 'job', text, transient: text === 'waiting' },
    });
  }
  t.clock.advance(100);
  await finish(t, 'done');
  const alerts = await eventsLog.recent({ types: ['alert'] });
  assert.deepEqual(
    alerts.map(e => Boolean(e.data.resolved)),
    [true, false, false, false]
  );
});

it('tracks overlapping account resets without model windows', async () => {
  for (const kind of ['weekly_opus', 'weekly_sonnet']) {
    await using t = await createTestServices();
    const now = t.clock.now();
    for (const [index, name] of ['session', 'weekly', kind].entries()) {
      await t.services.usageWindows.record({
        provider: 'claude',
        accountId: null,
        windows: [
          {
            kind: name,
            usedPercent: 95,
            observedAt: now,
            windowMinutes: null,
            resetsAt: now + 100 * (index + 1),
          },
        ],
      });
    }
    for (const expected of [1, 0]) {
      t.clock.advance(100);
      const alerts = await t.services.eventsLog.recent({ types: ['alert'] });
      assert.equal(alerts.filter(e => !e.data.resolved).length, expected);
    }
  }
});

it('retires recovered orchestrator screens independently', async () => {
  for (const screen of ['prompt', 'needs_login', 'needs_setup', 'stale']) {
    await using t = await createTestServices();
    const log = t.services.eventsLog;
    for (const orchestratorId of ['main', 'other']) {
      await log.append('alert', {
        data: { kind: `orchestrator.${screen}`, orchestratorId },
      });
    }
    if (screen === 'prompt') {
      await log.append('alert', {
        data: { kind: 'orchestrator.prompt_cleared', orchestratorId: 'main' },
      });
    } else {
      await log.append('orchestrator.state', {
        data: { state: 'running', orchestratorId: 'main' },
      });
    }
    const alerts = await log.recent({ types: ['alert'] });
    assert.deepEqual(
      alerts.slice(-2).map(e => Boolean(e.data.resolved)),
      [false, true]
    );
  }
});
