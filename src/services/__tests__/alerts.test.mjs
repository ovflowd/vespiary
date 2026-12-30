import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { setup, finish, awaitRetry } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

it('keeps failed review attempts on one actionable refusal alert', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  await t.services.settings.update('swarm', { fallbacks: ['claude', 'grok'] });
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
    /Review report refused after two retries.*final VERDICT.*fresh review/
  );
  assert.equal(incident.data.cta, 'Review again');
  assert.equal(incident.data.subjectTitle, work.title);
  assert.equal(Reflect.get(Object(incident.data.details), 'rounds').length, 3);
});

it('names an alert in plain words when its text is too long for a title', async () => {
  await using t = await createTestServices();
  const long = 'Something happened that takes a lot of words. '.repeat(4);
  /**
   * @param {string} kind - Producer
   * @param {string} text - What it says
   * @returns {Promise<Record<string, unknown>>}
   */
  const raise = async (kind, text) => {
    const { data } = await t.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: 'one' },
      data: { kind, level: 'warn', text },
    });
    return data;
  };
  const hooks = await raise('hooks', `a.json is missing. ${long}`);
  const other = await raise('hooks', `b.json is not executable. ${long}`);
  assert.equal(hooks.alertTitle, 'Security hooks need repair');
  assert.equal(other.dedupeKey, hooks.dedupeKey);
  assert.match(JSON.stringify(other.details), /b\.json is not executable/);
  const dialog = await raise('orchestrator.dialog', long);
  assert.equal(
    dialog.alertTitle,
    'Orchestrator waits at a confirmation dialog'
  );
  const short = await raise('orchestrator.failed', 'It exits with code 1');
  assert.equal(short.alertTitle, 'It exits with code 1');
  const unknown = await raise('some.new_kind', long);
  assert.match(
    String(unknown.alertTitle),
    /^Something happened.* … \(cut, \d+ more characters: .*\)$/
  );
});

it('keeps the end of an id in a title, without a hole and with the same key', async () => {
  await using t = await createTestServices();
  /**
   * @param {string} text - What the alert says
   * @returns {Promise<Record<string, unknown>>}
   */
  const raise = async text => {
    const { data } = await t.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: 'one' },
      data: { kind: 'job', level: 'info', text },
    });
    return data;
  };
  const id = 'j_01aaaaaaaaaaaaaaaaaaaab2c3d4';
  const merged = await raise(`Job ${id} PR #12 merged`);
  assert.equal(merged.alertTitle, 'Job b2c3d4 PR #12 merged');
  assert.match(String(merged.dedupeKey), /"Job {2}PR #12 merged"/);
  const prefixed = await raise(`Job ${id}: checks failed`);
  assert.equal(prefixed.alertTitle, 'checks failed');
});

it('closes only the recovered node and separates new incidents', async () => {
  await using t = await createTestServices();
  for (const id of ['one', 'two']) {
    await t.services.nodes.register({
      id,
      name: id,
      role: 'member',
      version: '1',
    });
  }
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
  await log.sweepAlerts();
  const events = await log.recent({ types: ['alert'] });
  assert.deepEqual(
    events.map(e => Boolean(e.data.resolved)),
    [false, false, false, true]
  );
  assert.equal(events[3].data.resolution, 'Node recovered');
  assert.equal(events[1].data.severity, 'success');
  assert.equal(events[0].data.dedupeKey, events[3].data.dedupeKey);
  assert.notEqual(events[0].data.dedupeKey, events[2].data.dedupeKey);
});

it('closes a pause once the orchestrator moves, and the move once it is back', async () => {
  await using t = await createTestServices();
  const log = t.services.eventsLog;
  for (const data of [
    { kind: 'orchestrator.usage_limited', level: 'warn' },
    { kind: 'orchestrator.moved', level: 'warn', severity: 'warning' },
    { kind: 'orchestrator.moved', level: 'info', severity: 'success' },
  ]) {
    await log.append('alert', {
      subject: { kind: 'orchestrator', id: 'node' },
      data: { orchestratorId: 'main', text: data.level, ...data },
    });
  }
  await log.sweepAlerts();
  const events = await log.recent({ types: ['alert'] });
  assert.deepEqual(
    events.map(({ data }) => [data.severity, Boolean(data.resolved)]),
    [
      ['success', false],
      ['warning', true],
      ['warning', true],
    ]
  );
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
  await t.services.eventsLog.sweepAlerts();
  const [past] = await t.services.eventsLog.recent({ types: ['alert'] });
  assert.equal(past.data.resolved, true);
  assert.equal(past.data.resolution, 'Reset time passed');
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
  await eventsLog.sweepAlerts();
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
            resetsAt: now + 2 * MINUTE_MS * (index + 1),
          },
        ],
      });
    }
    for (const expected of [1, 0]) {
      t.clock.advance(2 * MINUTE_MS);
      await t.services.eventsLog.sweepAlerts();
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
    await log.sweepAlerts();
    const alerts = await log.recent({ types: ['alert'] });
    assert.deepEqual(
      alerts.slice(-2).map(e => Boolean(e.data.resolved)),
      [false, true]
    );
  }
});
