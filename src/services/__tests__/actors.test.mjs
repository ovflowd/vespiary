import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { publicEventData } from '#services/logs/redaction.mjs';
import { fromJson } from '#store/columns.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { notifications } from '../notifications.mjs';

const orchestrator = 'token:orchestrator';

/** An approval as rc.5 stored it. */
const masked = 'Delete 1 finished job; asked over MCP by token=[redacted]';

describe('actors', () => {
  it('stay readable in events, live, stored and in the log', async () => {
    await using t = await createTestServices();
    const { services: s, store } = t;
    const project = await createProject(s);
    const job = await s.queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build' },
      { by: orchestrator }
    );
    await s.queue.park(job.id, { by: orchestrator });
    await s.queue.resume(job.id, { by: orchestrator });
    await s.jobs.progress(job.id, 'Half done', { by: `token:job ${job.id}` });
    await s.board.set('Plan', { by: 'token:orchestrator:east' });

    const actors = {
      'job.queued': orchestrator,
      'job.parked': orchestrator,
      'job.requeued': orchestrator,
      'job.progress': `token:job ${job.id}`,
      'board.updated': 'token:orchestrator:east',
    };
    const recent = await s.eventsLog.recent({ limit: 50 });
    const { entries } = await s.logs.list();
    for (const [type, by] of Object.entries(actors)) {
      const row = await store.get('SELECT data FROM events WHERE type = ?', [
        type,
      ]);
      assert.equal(fromJson(row?.data, {}).by, by, `${type} on disk`);
      const live = t.eventsOf(type)[0];
      assert.equal(publicEventData(live?.data ?? {}).by, by, `${type} live`);
      const stored = recent.find(event => event.type === type);
      assert.equal(stored?.data.by, by, `${type} stored`);
      const logged = entries.find(entry => entry.type === type);
      assert.equal(logged?.data.by, by, `${type} logged`);
    }
  });

  it('do not loosen the masking of anything else', () => {
    for (const text of ['token:abc123', 'token=abc123', 'token: abc123']) {
      const data = publicEventData({
        by: 'token:ops',
        text: `failed with ${text}`,
        detail: { by: text },
      });
      assert.equal(data.by, 'token:ops');
      assert.doesNotMatch(JSON.stringify(data), /abc123/, text);
    }
    for (const by of [
      'token: abc123',
      'token=abc123',
      'token:sk-abc123def456ghi789',
    ]) {
      assert.doesNotMatch(String(publicEventData({ by }).by), /abc123/, by);
    }
  });

  it('stay readable in the inbox', async () => {
    await using t = await createTestServices();
    const { services: s, clock } = t;
    for (const requestedBy of [orchestrator, 'Release bot via token:ops']) {
      await s.approvals.create({
        kind: 'command',
        summary: 'Deploy with token=abc123',
        requestedBy,
        timeoutSec: 60,
      });
      clock.advance(1);
    }
    const { items } = await notifications(
      s,
      { projectIds: null, owner: 'alice', admin: true },
      clock.now(),
      { cursor: 0, limit: 10 }
    );
    assert.deepEqual(
      items.map(row => row.requestedBy),
      ['Release bot via ops', orchestrator]
    );
    assert.doesNotMatch(JSON.stringify(items), /abc123/);
  });

  it('read well in events and approvals stored before', async () => {
    await using t = await createTestServices();
    const { services: s, store, clock } = t;
    /** @type {[string, string, Record<string, unknown>][]} */
    const rows = [
      ['request', 'request.posted', { from: orchestrator, title: 'Plan' }],
      ['request', 'request.posted', { from: 'CI via token:ops', title: 'Go' }],
      [
        'approval',
        'approval.requested',
        { kind: 'mcp.confirm', summary: masked },
      ],
    ];
    for (const [kind, type, data] of rows) {
      await store.run(
        'INSERT INTO events(at, type, node_id, subject_kind, subject_id, data) VALUES(?, ?, ?, ?, ?, ?)',
        [clock.now(), type, 'n1', kind, 'x', JSON.stringify(data)]
      );
    }
    const events = await s.eventsLog.recent({ limit: 10 });
    const { entries } = await s.logs.list();
    for (const list of [events, entries]) {
      const shown = list.map(({ data }) => publicEventData(data));
      assert.deepEqual(
        shown.map(data => data.from ?? data.summary),
        [
          'Delete 1 finished job; asked over MCP by a token',
          'CI via ops',
          'the orchestrator',
        ]
      );
    }

    for (const [kind, summary, expected] of [
      [
        'mcp.confirm',
        masked,
        'Delete 1 finished job; asked over MCP by a token',
      ],
      [
        'runner.job',
        'Run job j_1 "Build" (project p_1, codex, rw). Queued by token:ops while a remote runner session had a request open.',
        'Run job j_1 "Build" (project p_1, codex, rw). Queued by ops while a remote runner session had a request open.',
      ],
    ]) {
      const approval = await s.approvals.create(
        { kind, summary: 'x', requestedBy: 'cli' },
        { system: true }
      );
      await store.run('UPDATE approvals SET summary = ? WHERE id = ?', [
        summary,
        approval.id,
      ]);
      const read = await s.approvals.get(approval.id);
      assert.equal(read.summary, expected);
    }
  });

  it('mask a secret in the name a caller gives itself', async () => {
    await using t = await createTestServices();
    const { services: s, clock } = t;
    for (const [fromLabel, title] of [
      ['CI via token:ops', 'named'],
      ['token:abc123 via token:ops', 'secret'],
    ]) {
      await s.requests.post({
        kind: 'question',
        title,
        text: title,
        source: 'mcp',
        fromLabel,
      });
      await s.approvals.create({
        kind: 'command',
        summary: title,
        requestedBy: fromLabel,
      });
      await s.audit.record({
        actor: fromLabel,
        via: 'daemon',
        action: 'approval.request',
        target: 'K7Q2',
      });
    }
    const events = await s.eventsLog.recent({ limit: 50 });
    const { entries } = await s.logs.list({ includeAudit: true });
    const { items } = await notifications(
      s,
      { projectIds: null, owner: 'alice', admin: true },
      clock.now(),
      { cursor: 0, limit: 50 }
    );
    const shown = [
      ...events.map(({ data }) => publicEventData(data)),
      ...entries,
      ...items,
    ];
    assert.doesNotMatch(JSON.stringify(shown), /abc123/);
    const named = events.find(({ data }) => data.title === 'named');
    assert.equal(named?.data.from, 'CI via ops');
    const asked = entries.filter(entry => entry.source === 'audit');
    assert.ok(asked.some(({ actor }) => actor?.name === 'CI via token:ops'));
    assert.ok(items.some(({ requestedBy }) => requestedBy === 'CI via ops'));
  });

  it('are named when they may not decide', async () => {
    await using t = await createTestServices();
    const { services: s } = t;
    const { ref } = await s.approvals.create({
      kind: 'command',
      summary: 'Deploy',
      requestedBy: 'cli',
    });
    await assert.rejects(
      s.approvals.decide(ref, {
        approve: true,
        by: 'token:ops',
        via: 'token',
        roles: ['member'],
        permissions: {
          actions: ['approve'],
          projects: ['web'],
          chats: ['dm'],
          channels: null,
        },
      }),
      { message: 'ops may not decide approvals outside their projects' }
    );
  });

  it('are named in the reason of a cancelled job, also an older one', async () => {
    await using t = await createTestServices();
    const { services: s, store } = t;
    const project = await createProject(s);
    const add = () =>
      s.queue.enqueue(
        { project: project.id, title: 'Build', prompt: 'Build' },
        { by: 'cli' }
      );
    const job = await add();
    const cancelled = await s.queue.cancel(job.id, { by: orchestrator });
    assert.equal(cancelled.error, 'cancelled by the orchestrator');

    await store.run('UPDATE jobs SET error = ? WHERE id = ?', [
      'cancelled by token:release',
      job.id,
    ]);
    const older = await s.jobs.get(job.id);
    assert.equal(older.error, 'cancelled by release');

    const queued = await add();
    await s.queue.clear({}, { by: orchestrator });
    const cleared = await s.jobs.get(queued.id);
    assert.equal(cleared.error, 'queue cleared by the orchestrator');
  });
});
