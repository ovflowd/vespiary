import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { BODY_LIMITS } from '../format.mjs';
import { enqueueInternal, enqueueNotification } from '../outbox.mjs';
import { marked } from '../style.mjs';
import { dms, groups } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @param {Harness} h - Test hub
 * @param {string} [text] - Question
 * @returns {Promise<{id:string}>} Queued entry
 */
const question = (h, text = 'Choose a date') =>
  // A person's own words, which are never cut.
  enqueueNotification(
    h.services,
    { kind: 'question', text, to: ['Alice'] },
    { now: h.clock.now() }
  );

/** @param {Harness} h - Test hub
 * @param {number} minutes - Time until next pass
 */
const drain = async (h, minutes) => {
  h.clock.advance(minutes * MINUTE_MS);
  await h.hub.drainOutbox();
};

/** Simulate a transport outage. */
const fail = async () => {
  throw new Error('offline');
};

for (const route of ['private', 'daily', 'group', 'long']) {
  it(`retries only undelivered digest content on ${route} routes`, async t => {
    const group = route === 'group';
    const frequency = route === 'daily' ? 'daily' : '1m';
    const h = await createHarness({
      channels: [
        {
          id: 'wa',
          platform: 'whatsapp',
          group: GROUP,
          groupMessages: ['progress'],
        },
      ],
      messaging: {
        web: { enabled: false },
        progress: { dailyBrief: '09:00' },
        notifications: {
          defaults: { questions: frequency, progress: frequency },
        },
      },
    });
    t.after(() => h.stop());
    h.clock.advance(Date.UTC(2026, 11, 12, 8, 59) - h.clock.now());
    const adapter = h.platform();
    if (group) {
      t.mock.method(adapter, 'sendGroup').mock.mockImplementationOnce(fail, 1);
    } else {
      t.mock.method(adapter, 'sendDm').mock.mockImplementationOnce(fail, 1);
    }
    const lines =
      route === 'long'
        ? ['a'.repeat(3100) + 'b'.repeat(2000)]
        : Array.from(
            { length: 5 },
            (_, i) => `start${i} ${'x'.repeat(1500)} end${i}`
          );
    for (const text of lines) {
      if (group) {
        await enqueueInternal(
          h.services,
          {
            kind: 'progress',
            category: 'progress',
            text: 'private',
            groupText: text,
          },
          h.clock.now()
        );
      } else {
        await question(h, text);
      }
    }
    await drain(h, 1);
    await drain(h, 1);
    await drain(h, 1);
    const sent = group ? groups(h) : dms(h);
    const all = sent.map(m => m.text).join('\n');
    assert.doesNotMatch(all, /private/);
    if (route === 'long') {
      assert.equal(all.match(/a{100,}/g)?.join('').length, 3100);
      assert.equal(all.match(/b{10,}/g)?.join('').length, 2000);
    } else {
      for (const line of lines) {
        assert.equal(all.split(line).length, 2);
      }
    }
  });
}

for (const scenario of [
  'DM schedule change',
  'primary recovery',
  'group schedule change',
]) {
  it(`resumes a partial digest on immediate delivery after ${scenario}`, async t => {
    const group = scenario === 'group schedule change';
    const recovery = scenario === 'primary recovery';
    const h = await createHarness({
      channels: recovery
        ? ['wa', 'second'].map(id => ({ id, platform: 'whatsapp' }))
        : [
            {
              id: 'wa',
              platform: 'whatsapp',
              group: GROUP,
              groupMessages: ['progress'],
            },
          ],
      messaging: {
        web: { enabled: false },
        rateLimit: { perHour: 1 },
        notifications: {
          defaults: { questions: '1m', progress: '1m' },
          channels: recovery ? { wa: { dm: { questions: 'immediate' } } } : {},
        },
      },
    });
    t.after(() => h.stop());
    if (recovery) {
      t.mock.method(h.platform(), 'sendDm').mock.mockImplementationOnce(fail);
    }
    const text = `START ${'a'.repeat(3100)}${'b'.repeat(group ? 4000 : 2000)} END`;
    const entry = group
      ? enqueueInternal(
          h.services,
          {
            kind: 'progress',
            category: 'progress',
            text: 'private',
            groupText: text,
          },
          h.clock.now()
        )
      : question(h, text);
    const { id } = await entry;
    await drain(h, 1);
    const first = group ? groups(h) : dms(h, recovery ? 'second' : 'wa');
    assert.equal(first.length, 1);
    const size = BODY_LIMITS.whatsapp;
    // Offsets count the digest line, which starts with its category's emoji.
    const line = marked(group ? 'progress' : 'questions', text);
    assert.ok(first[0].text.includes(line.slice(0, size)));
    if (!recovery) {
      await h.services.settings.update('messaging', {
        notifications: {
          defaults: { questions: 'immediate', progress: 'immediate' },
        },
      });
      await h.hub.reconcile();
    }
    const alice = await h.services.people.get('Alice');
    const target = group ? 'group:wa' : `dm:${alice.id}`;
    let count = recovery ? 0 : 1;
    for (let offset = size; offset < line.length; offset += size) {
      const queued = await h.services.kv.get(OUTBOX_NAMESPACE, id);
      assert.partialDeepStrictEqual(queued, {
        done: [`offset:${target}:${offset}`],
      });
      await drain(h, 61);
      const sent = group ? groups(h) : dms(h);
      count++;
      assert.equal(sent.length, count);
      assert.doesNotMatch(sent[count - 1].text, /START|private/);
      assert.ok(
        sent[count - 1].text.includes(line.slice(offset, offset + size))
      );
    }
    const remaining = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.ok(!remaining.includes(id));
  });
}

for (const route of ['group', 'DM']) {
  it(`leaves the question budget available after resumed ${route} progress`, async t => {
    const group = route === 'group';
    const h = await createHarness({
      channels: [
        {
          id: 'wa',
          platform: 'whatsapp',
          group: GROUP,
          groupMessages: group ? ['progress'] : [],
        },
      ],
      messaging: {
        web: { enabled: false },
        rateLimit: { perHour: 1 },
        notifications: { defaults: { progress: '1m', questions: 'immediate' } },
      },
    });
    t.after(() => h.stop());
    const text = `START ${'a'.repeat(5100)} END`;
    await (group
      ? enqueueInternal(
          h.services,
          {
            kind: 'progress',
            category: 'progress',
            text: 'private',
            groupText: text,
          },
          h.clock.now()
        )
      : enqueueNotification(
          h.services,
          { kind: 'progress', text, to: ['Alice'] },
          { now: h.clock.now() }
        ));
    const sent = group ? groups : dms;
    await drain(h, 1);
    assert.equal(sent(h).length, 1);
    await h.services.settings.update('messaging', {
      notifications: { defaults: { progress: 'immediate' } },
    });
    await h.hub.reconcile();
    await drain(h, 61);
    assert.match(sent(h)[1].text, /END/);
    await question(h);
    await drain(h, 0);
    assert.match(dms(h).at(-1)?.text ?? '', /Choose a date/);
  });
}

for (const minute of [0, 30]) {
  it(`keeps daily questions due after overnight silence at minute ${minute}`, async t => {
    const h = await createHarness({
      messaging: {
        progress: { dailyBrief: '23:00' },
        notifications: {
          defaults: { questions: 'daily' },
          quietStart: '22:00',
          quietEnd: '07:00',
        },
      },
    });
    t.after(() => h.stop());
    h.clock.advance(Date.UTC(2026, 11, 12, 23, minute) - h.clock.now());
    await question(h);
    await drain(h, 0);
    await drain(h, 8 * 60 - minute);
    assert.deepEqual(h.sent(), []);
    await drain(h, 16 * 60);
    assert.deepEqual(h.sent(), []);
    await drain(h, (minute ? 32 : 8) * 60);
    assert.equal(dms(h).length, 1);
  });
}

for (const [mode, questions] of [
  ['failure', '1m'],
  ['refusal', '1m'],
  ['slower', '2m'],
  ['disabled', 'never'],
]) {
  it(`uses the next eligible deferred DM route after ${mode}`, async t => {
    const h = await createHarness({
      channels: ['wa', 'second', 'last'].map(id => ({
        id,
        platform: 'whatsapp',
      })),
      messaging: {
        notifications: {
          defaults: { questions: '1m' },
          channels: {
            second: {
              dm: {
                questions,
              },
            },
          },
        },
      },
    });
    t.after(() => h.stop());
    if (mode === 'refusal') {
      h.platform().memory.refuseDm(PHONES.alice);
    } else {
      h.platform().sendDm = fail;
    }
    await question(h);
    await drain(h, 1);
    if (mode === 'slower') {
      assert.deepEqual(h.sent('second'), []);
    }
    await drain(h, 1);
    await drain(h, 1);
    assert.equal(dms(h, 'second').length, mode === 'disabled' ? 0 : 1);
    assert.equal(dms(h, 'last').length, mode === 'disabled' ? 1 : 0);
  });
}

for (const kind of ['review-cap', 'decision']) {
  for (const frequency of ['immediate', '1m']) {
    it(`rechecks restricted approval recipients after demotion for ${kind} at ${frequency}`, async t => {
      const h = await createHarness({
        messaging: {
          notifications: {
            defaults: { approvals: frequency },
            quietStart: '06:00',
            quietEnd: '07:00',
          },
        },
      });
      t.after(() => h.stop());
      h.clock.advance(Date.UTC(2026, 11, 12, 6, 59) - h.clock.now());
      const { people, approvals } = h.services;
      const bob = await people.get('Bob');
      await people.update(bob.id, { roles: ['owner'] });
      if (kind === 'decision') {
        await approvals.createDecision(
          {
            title: 'Choose',
            context: 'Which one?',
            options: [
              { label: 'Now', consequence: 'Proceed' },
              { label: 'Later', consequence: 'Wait' },
            ],
            expires_in: 3600,
          },
          { by: 'token:orchestrator' }
        );
      } else {
        await approvals.create(
          {
            kind,
            summary: 'Private review',
            requestedBy: 'test',
            timeoutSec: 3600,
          },
          { system: true }
        );
      }
      await h.settle();
      assert.deepEqual(h.sent(), []);
      await people.update(bob.id, { roles: ['approver'] });
      await drain(h, 1);
      assert.deepEqual(
        dms(h).map(m => m.to),
        [PHONES.alice]
      );
    });
  }
}
