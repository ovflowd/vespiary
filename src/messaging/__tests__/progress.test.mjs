import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { notifications } from '#services/notifications.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { briefDue, buildBrief, localTime, sendDueBrief } from '../brief.mjs';
import { BRIEF_NAMESPACE } from '../constants.mjs';
import { PHONES, createHarness } from './fixtures/harness.mjs';

/** @import { HumanRequest } from '../../services/request-types.d.ts' */
/** @import { SentDmItem } from '../platforms/memory.mjs' */
/** @import { UsageWindowsRecord } from '../../services/models.d.ts' */
/** @import { VespiaryEvent } from '../../core/types.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

afterEach(async () => {
  await h?.stop();
  h = null;
});

/**
 * @param {Harness} harness
 * @returns {SentDmItem[]}
 */
const privateNotices = harness =>
  harness.sent().filter(item => item.type === 'dm');

/**
 * @param {Harness} harness
 * @param {string} type
 * @param {Record<string, unknown>} data
 * @returns {Promise<VespiaryEvent>}
 */
const emit = (harness, type, data) =>
  harness.services.eventsLog.append(type, { data });

/**
 * @param {number} hour
 * @param {number} [minute]
 * @returns {number}
 */
const utc = (hour, minute = 0) => Date.UTC(2026, 11, 12, hour, minute);

describe('progress reporter', () => {
  it('batches job events at the normal level and leaves out the chatty ones', async () => {
    h = await createHarness({ messaging: { progress: { level: 'normal' } } });
    await emit(h, 'job.queued', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAA1',
      title: 'Queued thing',
    });
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2',
      title: 'Fix the login',
    });
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAD4',
      title: 'Signed change',
      branchNotPushed: true,
      pushCause: 'certificate',
      savedOn: 'n1',
    });
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAF6',
      title: 'Older node',
      branchNotPushed: true,
    });
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAE5',
      title: 'Local change',
      pushSkipped: 'project-disabled',
    });
    await emit(h, 'job.failed', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAC3',
      title: 'Broken',
      error: 'exit 1 Bearer dummy123',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    const [batch] = privateNotices(h);
    assert.ok(batch);
    assert.match(batch.text, /^⏳|Progress/);
    assert.match(batch.text, /✅ Done: job `AAAAB2` `Fix the login`\n/);
    assert.match(
      batch.text,
      /✅ Done, branch not pushed: job `AAAAD4` `Signed change`: certificate not trusted\. Work saved on node `n1`\n/
    );
    assert.match(
      batch.text,
      /✅ Done, branch not pushed: job `AAAAF6` `Older node`\n/
    );
    assert.match(batch.text, /Local change` .*keeps branches local/);
    assert.match(batch.text, /❌ Failed: job `AAAAC3` `Broken`: `exit 1/);
    assert.doesNotMatch(batch.text, /Queued thing|dummy123/);
    assert.equal(privateNotices(h).length, 1);
  });

  it('reports the gate summary with a link to the stored output', async () => {
    h = await createHarness({ messaging: { progress: { level: 'normal' } } });
    await h.services.settings.update('instance', {
      publicUrl: 'https://hive.example',
    });
    const jobId = 'j_01AAAAAAAAAAAAAAAAAAAAAC3';
    await emit(h, 'job.failed', {
      jobId,
      title: 'Broken check',
      error:
        'blocked: gate failing\n["npm","run","test:changed"] (1)\nRaw stack trace',
      gateFailureSummary:
        'Check failed · npm run test:changed (exit 1). 1 test failed · prints `<a>` safely',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    const text = privateNotices(h)[0]?.text ?? '';
    assert.match(
      text,
      /npm run test:changed \(exit 1\). 1 test failed · prints ˋ<a>ˋ safely/
    );
    assert.match(
      text,
      /https:\/\/hive\.example\/jobs\/j_01AAAAAAAAAAAAAAAAAAAAAC3/
    );
    assert.doesNotMatch(text, /Raw stack trace/);
  });

  it('includes everything at the verbose level and only the essentials when quiet', async () => {
    h = await createHarness({
      messaging: { progress: { level: 'verbose', dailyBrief: null } },
    });
    await emit(h, 'job.queued', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAA1',
      title: 'Queued thing',
    });
    await emit(h, 'job.progress', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAA1',
      text: 'Bearer dummy123',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    assert.match(privateNotices(h)[0]?.text ?? '', /Bearer \[redacted\]/);
    assert.match(
      privateNotices(h)[0]?.text ?? '',
      /Queued: job `AAAAA1` `Queued thing`/
    );

    await h.services.settings.update('messaging', {
      progress: { level: 'quiet' },
    });
    await h.hub.reconcile();
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2',
      title: 'quietly done',
    });
    await emit(h, 'job.parked', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAC3',
      title: 'stuck',
      reason: 'attempts',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    const last = privateNotices(h).at(-1)?.text ?? '';
    assert.match(
      last,
      /Parked after its last attempt: job `AAAAC3` `stuck`\nTo do: retry or cancel it\./
    );
    assert.doesNotMatch(last, /quietly done/);
  });

  it('reports orchestrator state changes once', async () => {
    h = await createHarness({ messaging: { progress: { level: 'quiet' } } });
    await emit(h, 'orchestrator.state', { state: 'stale' });
    await emit(h, 'orchestrator.state', { state: 'stale' });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    assert.equal(
      (privateNotices(h)[0]?.text.match(/Orchestrator stale/g) ?? []).length,
      1
    );
  });

  it('tracks and names each orchestrator on its own', async () => {
    h = await createHarness({
      messaging: { progress: { level: 'verbose', dailyBrief: null } },
    });
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'main',
      state: 'stale',
    });
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'second',
      state: 'failed',
    });
    // main again in the same state: a repeat, though another came between.
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'main',
      state: 'stale',
    });
    // second's first stale is news, though main was stale last.
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'second',
      state: 'stale',
    });
    await emit(h, 'orchestrator.restarted', { orchestratorId: 'second' });
    await emit(h, 'orchestrator.handoff', {
      kind: 'request',
      id: 'r_01AAAAAAAAAAAAAAAAAAAAAAH9',
      from: 'second',
      to: 'main',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    const text = privateNotices(h)
      .map(item => item.text)
      .join('\n');
    assert.equal((text.match(/Orchestrator stale/g) ?? []).length, 1);
    assert.match(text, /Orchestrator second failed/);
    assert.match(text, /Orchestrator second stale/);
    assert.match(text, /Orchestrator second restarted/);
    assert.match(text, /Handed over: request `AAAAH9` from second to main/);
  });

  it('notes updates lost to the rate limit', async () => {
    h = await createHarness({
      messaging: { progress: { level: 'normal' }, rateLimit: { perHour: 1 } },
    });
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2',
      title: 'one',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB3',
      title: 'two',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    assert.equal(privateNotices(h).length, 1);
    h.clock.advance(3_600_001);
    await emit(h, 'job.succeeded', {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB4',
      title: 'three',
    });
    await h.hub.progress.idle();
    await h.hub.progress.flush();
    assert.match(
      privateNotices(h)[1]?.text ?? '',
      /1 earlier update\(s\) skipped/
    );
  });

  it('sends alerts by level to owners privately', async () => {
    h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
    });
    await emit(h, 'alert', {
      level: 'error',
      kind: 'disk',
      text: 'Disk 95% full Bearer dummy123',
    });
    await emit(h, 'alert', { level: 'info', kind: 'chatter', text: 'fyi' });
    await h.settle();
    const alerts = privateNotices(h);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]?.text ?? '', /^⛔ \*Error\*\nDisk 95% full/);
    assert.doesNotMatch(alerts[0]?.text ?? '', /dummy123/);
    assert.equal(alerts[0]?.to, PHONES.alice);
    assert.ok(
      h.sent().every(item => item.type !== 'dm' || item.to !== PHONES.bob),
      'an approver who is not an owner is not told about errors'
    );
    assert.ok(!h.sent().some(item => item.type === 'group'));
  });

  for (const estimated of [true, false]) {
    it(`refreshes ${estimated ? 'estimated' : 'reported'} usage resets without repeating chat warnings`, async () => {
      const harness = await createHarness({
        messaging: { progress: { level: 'normal' } },
      });
      h = harness;
      /**
       * @param {number} usedPercent - Observed account usage
       * @returns {Promise<UsageWindowsRecord>}
       */
      const record = usedPercent =>
        harness.services.usageWindows.record({
          provider: 'codex',
          accountId: null,
          windows: [
            {
              kind: 'session',
              usedPercent,
              observedAt: harness.clock.now(),
              windowMinutes: 60,
              resetsAt: estimated ? null : harness.clock.now() + 60 * 60_000,
            },
          ],
        });
      for (let i = 0; i < 3; i++) {
        await record(95);
        await harness.settle();
        harness.clock.advance(60_000);
      }
      await harness.services.eventsLog.sweepAlerts();
      const alerts = await harness.services.eventsLog.recent({
        types: ['alert'],
      });
      const high = alerts.filter(e => e.data.kind === 'usage.high');
      assert.equal(high[0]?.data.expiresAt, harness.clock.now() + 59 * 60_000);
      assert.equal(high.filter(e => !e.data.resolved).length, 1);
      assert.equal(privateNotices(harness).length, 1);

      await record(80);
      await harness.settle();
      harness.clock.advance(60_000);
      await record(95);
      await harness.settle();
      assert.equal(privateNotices(harness).length, 2);
    });
  }

  it('keeps one original severity and action per alert event', async () => {
    h = await createHarness();
    const owner = await h.services.people.get('Alice');
    const scope = {
      owner: `person:${owner.id}`,
      recipientId: owner.id,
      projectIds: null,
      admin: true,
      // Exclude the harness's pending WhatsApp terms review from alert counts.
      mayReview: false,
    };
    const page = { cursor: 0, limit: 100 };
    for (const level of ['error', 'info']) {
      await emit(h, 'alert', {
        kind: 'disk',
        level,
        text: 'Disk usage',
        broadcast: true,
      });
    }
    await h.settle();
    const inbox = await notifications(h.services, scope, h.clock.now(), page);
    assert.equal(inbox.count, 1);
    assert.equal(inbox.critical, 1);
    assert.deepEqual(
      inbox.items.map(row => row.severity),
      ['critical', 'info']
    );
    const remaining = await notifications(h.services, scope, h.clock.now(), {
      ...page,
      change: { action: 'dismiss', key: inbox.items[0]?.key ?? '' },
    });
    assert.equal(remaining.count, 0);
    assert.equal(remaining.items.length, 1);
    assert.equal(remaining.items[0]?.severity, 'info');
  });

  it('sends a broadcast alert at any progress level, without mentions', async () => {
    h = await createHarness();
    await h.services.settings.update('messaging', {
      progress: { level: 'quiet' },
    });
    await emit(h, 'alert', { level: 'warn', kind: 'chatter', text: 'quiet' });
    await emit(h, 'alert', {
      level: 'info',
      kind: 'orchestrator.usage_restored',
      text: 'The orchestrator is working again',
      broadcast: true,
    });
    await h.settle();
    const alerts = privateNotices(h);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]?.text ?? '', /working again/);
    assert.equal(alerts[0]?.to, PHONES.alice);
  });

  it('reminds about requests waiting for a human, at most every 15 minutes', async () => {
    h = await createHarness({ messaging: { progress: { level: 'normal' } } });
    const chat = await h.services.requests.post({
      text: 'help me',
      source: 'chat',
      fromLabel: 'Carol via WhatsApp',
    });
    const web = await h.services.requests.post({
      text: 'Native CI assertion diffs _(token=...)_',
      source: 'web',
      fromLabel: 'token:orchestrator',
    });
    await h.services.requests.handOff(chat.id, 'Needs human', { by: 'orch' });
    await h.services.requests.handOff(web.id, 'Needs human', { by: 'orch' });
    h.clock.advance(31 * 60_000);
    await h.hub.progress.checkUnanswered();
    await h.hub.drainOutbox();
    const [reminder] = privateNotices(h);
    assert.match(reminder?.text ?? '', /\*1\* request waiting/);
    assert.match(reminder?.text ?? '', /Carol via WhatsApp/);
    assert.equal(reminder?.to, PHONES.alice);
    h.clock.advance(31 * 60_000);
    await h.hub.progress.checkUnanswered();
    await h.hub.drainOutbox();
    assert.match(
      privateNotices(h)[1]?.text ?? '',
      /`Native CI assertion diffs _\(token=\.\.\.\)_ ` _\(the orchestrator\)_/
    );
    assert.doesNotMatch(privateNotices(h)[1]?.text ?? '', /help me/);
  });

  it('never reminds an owner of a message they sent themselves', async () => {
    h = await createHarness({ messaging: { progress: { level: 'normal' } } });
    const { requests } = h.services;
    const people = await h.services.people.list();
    const alice = people.find(person => person.name === 'Alice');
    const bob = people.find(person => person.name === 'Bob');
    assert.ok(alice && bob);
    /** @param {string} personId - The writer
     * @param {string} title - What it is called
     * @returns {Promise<HumanRequest>}
     */
    const write = (personId, title) =>
      requests.post({
        title,
        text: 'Any news?',
        source: 'chat',
        personId,
        fromLabel: 'someone via WhatsApp',
      });
    await write(alice.id, 'Mine');
    h.clock.advance(31 * 60_000);
    await h.hub.progress.checkUnanswered();
    await h.hub.drainOutbox();
    assert.deepEqual(privateNotices(h), []);

    await write(alice.id, 'Mine again');
    await write(bob.id, 'From Bob');
    h.clock.advance(31 * 60_000);
    await h.hub.progress.checkUnanswered();
    await h.hub.drainOutbox();
    const notices = privateNotices(h);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.to, PHONES.alice);
    assert.match(notices[0]?.text ?? '', /From Bob/);
    assert.doesNotMatch(notices[0]?.text ?? '', /Mine/);
  });

  it('reminds an owner of what a program of theirs asked with their token', async () => {
    h = await createHarness({ messaging: { progress: { level: 'normal' } } });
    const { requests } = h.services;
    const people = await h.services.people.list();
    const alice = people.find(person => person.name === 'Alice');
    assert.ok(alice);
    const { id } = await requests.post({
      title: 'Which branch?',
      text: 'Pick one',
      source: 'cli',
      personId: alice.id,
      fromLabel: 'token:n8n',
    });
    h.clock.advance(31 * 60_000);
    await h.hub.progress.checkUnanswered();
    await h.hub.drainOutbox();
    assert.deepEqual(privateNotices(h), [], 'the orchestrator still has it');

    await requests.handOff(id, 'Needs human', { by: 'orch' });
    h.clock.advance(31 * 60_000);
    await h.hub.progress.checkUnanswered();
    await h.hub.drainOutbox();
    const notices = privateNotices(h);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.to, PHONES.alice);
    assert.match(notices[0]?.text ?? '', /Which branch\?/);
  });
});

describe('daily brief', () => {
  it('knows local dates and times', () => {
    const at = Date.UTC(2026, 11, 12, 23, 30);
    assert.deepEqual(localTime(at, 'UTC'), {
      date: '2026-12-12',
      minutes: 23 * 60 + 30,
      label: 'Sat 2026-12-12',
    });
    assert.equal(localTime(at, 'Europe/Berlin').date, '2026-12-13');
  });

  it('is due once a day from its time, and skipped when more than two hours late', () => {
    const options = { timezone: 'UTC', dailyBrief: '09:00', lastDate: null };
    assert.equal(briefDue({ ...options, now: utc(8, 59) }).due, false);
    assert.deepEqual(briefDue({ ...options, now: utc(9, 0) }), {
      due: true,
      date: '2026-12-12',
      skip: false,
    });
    assert.equal(
      briefDue({ ...options, now: utc(9, 30), lastDate: '2026-12-12' }).due,
      false
    );
    assert.deepEqual(briefDue({ ...options, now: utc(11, 1) }), {
      due: false,
      date: '2026-12-12',
      skip: true,
    });
    assert.equal(
      briefDue({ ...options, dailyBrief: null, now: utc(9, 0) }).due,
      false
    );
  });

  it('summarizes the last day', async () => {
    h = await createHarness();
    await createProject(h.services, 'demo');
    await h.services.queue.enqueue(
      { project: 'demo', title: 'a job', prompt: 'x' },
      { by: 'test' }
    );
    await h.services.board.set('Working on the release\nsecond line', {
      by: 'orchestrator',
    });
    await emit(h, 'alert', {
      level: 'warn',
      kind: 'quota',
      text: 'close to the limit',
    });
    await emit(h, 'orchestrator.state', { state: 'working' });
    await h.services.nodes.register({
      id: 'n1',
      name: 'box',
      role: 'standalone',
      version: '0',
    });
    await h.services.nodes.register({
      id: 'n2',
      name: 'spare',
      role: 'member',
      version: '0',
    });
    await h.services.nodes.heartbeat('n1', {
      stats: { dataDisk: { mount: '/', pct: 82.4 } },
    });
    await h.services.nodes.heartbeat('n2', {
      stats: { dataDisk: { mount: '/', pct: 40 } },
    });
    await h.services.approvals.create({
      kind: 'command',
      summary: 'Pending command',
      requestedBy: 'orchestrator',
    });
    const text = await buildBrief(h.services, {
      now: h.clock.now(),
      timezone: 'UTC',
    });
    assert.match(
      text,
      /\*\*Disk\*\* box 82% \(janitor in pressure mode\), spare 40%/
    );
    assert.match(text, /\*\*Orchestrator\*\* working/);
    assert.match(text, /0 running, 1 queued, 0 parked/);
    assert.doesNotMatch(text, /Approvals|Pending command/);
    assert.match(text, /\*\*Alerts \(24 h\)\*\* close to the limit x1/);
    assert.match(text, /Working on the release/);
  });

  it('shows a board excerpt shorter than the note that it is cut', async () => {
    h = await createHarness();
    const lines = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
    await h.services.board.set(lines.join('\n'), { by: 'orchestrator' });
    const text = await buildBrief(h.services, {
      now: h.clock.now(),
      timezone: 'UTC',
    });
    assert.match(
      text,
      /\*\*Board\*\*\n> a\n> b\n> c\n> d\n> e\n> f\n> g\n> h … \(cut, 4 more characters\)/
    );
  });

  it("reports main's state in the brief whatever another orchestrator did", async () => {
    h = await createHarness();
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'main',
      state: 'working',
    });
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'second',
      state: 'failed',
    });
    const text = await buildBrief(h.services, {
      now: h.clock.now(),
      timezone: 'UTC',
    });
    assert.match(text, /\*\*Orchestrator\*\* working/);
    assert.doesNotMatch(text, /The orchestrator is failed/);
  });

  it('warns when the orchestrator waits on a sign-in', async () => {
    h = await createHarness();
    await emit(h, 'orchestrator.state', {
      orchestratorId: 'main',
      state: 'needs_login',
    });
    const text = await buildBrief(h.services, {
      now: h.clock.now(),
      timezone: 'UTC',
    });
    assert.match(
      text,
      /\*\*The orchestrator is waiting on a sign-in\.\*\*\nTo do: check it with `vespiary orchestrator status`\./
    );
  });

  it('is sent once per day by the scheduler', async () => {
    h = await createHarness({
      messaging: { progress: { level: 'normal', dailyBrief: '00:00' } },
    });
    const sent = await h.hub.sendBrief();
    assert.equal(sent, true);
    const again = await h.hub.sendBrief();
    assert.equal(again, false);
    await h.hub.drainOutbox();
    assert.match(privateNotices(h)[0]?.text ?? '', /Daily brief/);
    const lastDate = await h.services.kv.get(BRIEF_NAMESPACE, 'lastDate');
    assert.equal(typeof lastDate, 'string');
  });
});

it('preserves operational instructions in broadcasts', async () => {
  h = await createHarness({ messaging: { progress: { level: 'normal' } } });
  for (const instruction of [
    'prompt options',
    'needs_setup attach',
    'usage_limited reset',
  ]) {
    const text = 'Please read carefully. '.repeat(7) + instruction;
    await emit(h, 'alert', {
      broadcast: true,
      kind: `orchestrator.${instruction.split(' ')[0]}`,
      text,
    });
    await h.settle();
    assert.ok(privateNotices(h).at(-1)?.text.includes(instruction));
  }
});

it('bounds large briefs and retries failed scheduling', async () => {
  for (const size of [60, 80]) {
    await using t = await createTestServices();
    const { services } = t;
    const options = { now: utc(9), timezone: 'UTC', dailyBrief: '09:00' };
    t.clock.advance(options.now - t.clock.now());
    for (let i = 0; i < size; i++) {
      await services.eventsLog.append('alert', {
        subject: { kind: 'node', id: String(i) },
        data: { kind: 'node.stale', subjectTitle: 'n'.repeat(80) + i },
      });
    }
    const text = await buildBrief(services, options);
    assert.ok(text.length <= 6000);
    assert.match(text, /more alert groups/);
    const broken = {
      ...services,
      kv: {
        ...services.kv,
        set: async () => {
          throw new Error('outbox unavailable');
        },
      },
    };
    await assert.rejects(sendDueBrief(broken, options), /outbox unavailable/);
    const sent = await sendDueBrief(services, options);
    assert.equal(sent, true);
  }
});
