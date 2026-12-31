/** The orchestrator's own notes: what arrives at once and what waits. */
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { NOTES_NAMESPACE, OUTBOX_NAMESPACE } from '../constants.mjs';
import { enqueueNote } from '../notes.mjs';
import { pruneReminders } from '../schedule.mjs';
import { dms } from './delivery-helpers.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Harness } from './fixtures/harness.mjs' */

/**
 * @param {TestContext} t - Test to stop with
 * @param {Record<string, unknown>} [messaging] - Saved settings
 * @returns {Promise<Harness>} A hub at 09:00 UTC, two hours before the digest
 */
const harness = async (t, messaging = {}) => {
  const h = await createHarness({
    messaging: { web: { enabled: false }, ...messaging },
  });
  t.after(() => h.stop());
  h.clock.advance(Date.UTC(2026, 11, 30, 9) - h.clock.now());
  return h;
};

/**
 * @param {Harness} h - Hub
 * @param {Parameters<typeof enqueueNote>[1]} input - Note
 * @returns {ReturnType<typeof enqueueNote>} What the orchestrator is told
 */
const note = async (h, input) => {
  const queued = await enqueueNote(h.services, input, h.clock.now());
  await h.hub.drainOutbox();
  return queued;
};

/** @param {Harness} h - Hub
 * @param {string} [phone] - Recipient
 * @returns {string[]} What they got */
const got = (h, phone = PHONES.alice) =>
  dms(h).flatMap(item => (item.to === phone ? [item.text] : []));

/** @param {Harness} h - Hub
 * @param {number} hours - How long to wait */
const wait = async (h, hours) => {
  h.clock.advance(hours * HOUR_MS);
  await h.hub.drainOutbox();
};

it('keeps information, progress and good news for one daily message', async t => {
  const h = await harness(t);
  const told = await note(h, { text: 'Landed 3 changes.', to: ['Alice'] });
  assert.match(told.note ?? '', /daily digest.*11:00/i);
  await note(h, { title: 'Login page', text: 'Two reviews are left.' });
  await note(h, { kind: 'progress', text: 'Halfway.', to: ['role:owner'] });
  assert.deepEqual(got(h), []);
  await wait(h, 2);
  assert.equal(got(h).length, 1);
  assert.match(
    got(h)[0],
    /Landed 3 changes\.[^]*Login page · Two reviews are left[^]*Halfway/
  );
  assert.deepEqual(got(h, PHONES.bob), []);
});

it('sends what a person must act on at once, three times an hour, and loses nothing', async t => {
  const h = await harness(t);
  for (const kind of /** @type {const} */ (['question', 'blocked', 'alert'])) {
    const told = await note(h, { kind, text: `Now ${kind}`, to: ['Alice'] });
    assert.equal(told.note, undefined);
  }
  assert.equal(got(h).length, 3);
  // Bob has had none, so his arrives.
  const mixed = await note(h, {
    kind: 'question',
    text: 'One too many',
    to: ['Alice', 'Bob'],
  });
  assert.match(mixed.note ?? '', /Alice.*daily digest.*decision_request/);
  assert.doesNotMatch(mixed.note ?? '', /Bob/);
  assert.equal(got(h).length, 3);
  assert.equal(got(h, PHONES.bob).length, 1);
  await wait(h, 1.01);
  await note(h, { kind: 'question', text: 'A new hour', to: ['Alice'] });
  assert.equal(got(h).length, 4);
  await wait(h, 1);
  assert.equal(got(h).length, 5);
  assert.match(got(h)[4], /One too many/);
  assert.equal(got(h, PHONES.bob).length, 1);
});

it('sends an alert to the owners even without a recipient', async t => {
  const h = await harness(t);
  await note(h, { kind: 'alert', text: 'The site is down.' });
  assert.match(got(h)[0], /The site is down/);
  assert.equal(dms(h).length, 1);
});

it('never holds back an approval once the notes of the hour are used up', async t => {
  const h = await harness(t);
  for (const text of ['One?', 'Two?', 'Three?', 'Four?']) {
    await note(h, { kind: 'question', text });
  }
  assert.equal(got(h).length, 3);
  for (let i = 0; i < 5; i++) {
    await h.services.approvals.create({
      kind: 'command',
      summary: `Step ${i}`,
      requestedBy: 'orchestrator',
    });
  }
  await h.settle();
  assert.equal(got(h).length, 8);
});

for (const [rules, now, later] of /** @type {const} */ ([
  [{ messages: 'immediate' }, 1, 1],
  [{ messages: 'never' }, 0, 0],
  [{ messages: '60m' }, 0, 1],
])) {
  it(`follows a saved ${rules.messages} rule instead`, async t => {
    const h = await harness(t, { notifications: { defaults: rules } });
    await note(h, { text: 'FYI', to: ['Alice'] });
    assert.equal(got(h).length, now);
    await wait(h, 1.1);
    assert.equal(got(h).length, later);
  });
}

for (const driver of DRIVERS) {
  it(`counts notes that arrive together on ${driver}`, async () => {
    await using h = await createTestServices({ driver });
    await h.services.people.create({ name: 'Alice', roles: ['owner'] });
    const told = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        enqueueNote(
          h.services,
          { kind: 'question', text: `Q${i}`, to: ['Alice'] },
          h.clock.now()
        )
      )
    );
    assert.equal(told.filter(item => !item.note).length, 3);
    const [saved] = await h.services.kv.keys(OUTBOX_NAMESPACE);
    const entry = await h.services.kv.get(OUTBOX_NAMESPACE, saved);
    // An older leader validates the message strictly.
    assert.ok(!('digestFor' in entry.message));
  });
}

it('refuses a long note and an unknown name', async t => {
  const h = await harness(t);
  await assert.rejects(
    enqueueNote(h.services, { text: 'x'.repeat(401) }, h.clock.now()),
    /at most 400 characters/
  );
  await assert.rejects(
    enqueueNote(h.services, { text: 'hi', to: ['Nobody'] }, h.clock.now()),
    /unknown notification recipient/
  );
});

it('joins job lines of one pass once a rule or quiet hours are saved', async t => {
  const h = await harness(t, {
    progress: { level: 'normal' },
    notifications: { quietStart: '22:00', quietEnd: '07:00' },
  });
  for (const title of ['One', 'Two', 'Three']) {
    await h.services.eventsLog.append('job.succeeded', {
      data: { jobId: `j_01${title.toLowerCase().padEnd(24, 'a')}`, title },
    });
  }
  await h.settle();
  assert.equal(got(h).length, 1);
  assert.match(got(h)[0], /`One`\n.*`Two`\n.*`Three`/);
});

it('lets nothing that asks for a person hide in a digest of progress', async t => {
  const h = await harness(t, {
    progress: { level: 'normal' },
    notifications: { quietStart: '22:00', quietEnd: '07:00' },
  });
  const { eventsLog } = h.services;
  for (const title of ['One', 'Two']) {
    const jobId = `j_01${title.toLowerCase().padEnd(24, 'a')}`;
    await eventsLog.append('job.succeeded', { data: { jobId, title } });
    await eventsLog.append('job.failed', { data: { jobId, title } });
  }
  await eventsLog.append('orchestrator.state', {
    data: { state: 'failed', detail: 'it could not start' },
  });
  await h.settle();
  const texts = got(h);
  assert.equal(texts.length, 4);
  assert.equal(texts.filter(text => /Error\*\n.*failed/.test(text)).length, 1);
  assert.equal(
    texts.filter(text => /Job failed\*\nFailed/.test(text)).length,
    2
  );
  assert.equal(texts.filter(text => /Done.*\n.*Done/.test(text)).length, 1);
});

for (const [rules, kind, arrive, answer] of /** @type {const} */ ([
  [{ questions: 'immediate' }, 'question', 5, undefined],
  [{ questions: 'immediate' }, 'blocked', 5, undefined],
  [{ messages: 'immediate' }, 'alert', 5, undefined],
  [{ questions: '60m' }, 'question', 0, /rule for questions.*60m/],
  // Another category's rule says nothing about questions.
  [{ messages: 'immediate' }, 'question', 3, /daily digest/],
  [{ questions: 'inherit' }, 'question', 3, /daily digest/],
])) {
  it(`tells the truth about ${kind} with ${JSON.stringify(rules)}`, async t => {
    const h = await harness(t, { notifications: { defaults: rules } });
    let told;
    for (let i = 0; i < 5; i++) {
      told = await note(h, { kind, text: `Matter ${i}`, to: ['Alice'] });
    }
    assert.equal(got(h).length, arrive);
    if (answer) {
      assert.match(told?.note ?? '', answer);
    } else {
      assert.equal(told?.note, undefined);
    }
  });
}

it('does not count what a rule covers', async t => {
  const h = await harness(t, {
    notifications: { defaults: { questions: 'immediate' } },
  });
  for (let i = 0; i < 3; i++) {
    await note(h, { kind: 'question', text: `Q${i}`, to: ['Alice'] });
  }
  const told = await note(h, {
    kind: 'alert',
    text: 'The site is down.',
    to: ['Alice'],
  });
  assert.equal(told.note, undefined);
  assert.equal(got(h).length, 4);
});

it('does not promise a wait that a rule of one channel can overrule', async t => {
  const h = await harness(t, {
    notifications: { channels: { wa: { dm: { questions: 'immediate' } } } },
  });
  let told;
  for (let i = 0; i < 4; i++) {
    told = await note(h, { kind: 'question', text: `Q${i}`, to: ['Alice'] });
  }
  assert.equal(got(h).length, 4);
  assert.match(told?.note ?? '', /unless a notification rule says otherwise/);
});

it('delivers a progress note where progress of jobs is off', async t => {
  const h = await harness(t, {
    channels: [{ id: 'wa', platform: 'whatsapp', dm: true, progress: false }],
  });
  await note(h, { kind: 'progress', text: 'Halfway.', to: ['Alice'] });
  await wait(h, 2);
  assert.match(got(h)[0] ?? '', /Halfway/);
});

it('tries the next channel for a note that waited', async t => {
  const h = await harness(t, {
    channels: ['wa', 'second'].map(id => ({
      id,
      platform: 'whatsapp',
      dm: true,
    })),
  });
  t.mock.method(h.platform(), 'sendDm', async () => {
    throw new Error('offline');
  });
  await note(h, { text: 'Landed 3 changes.' });
  await wait(h, 2);
  assert.match(dms(h, 'second')[0]?.text ?? '', /Landed 3 changes/);
});

it('forgets old counts', async t => {
  const h = await harness(t);
  const { kv } = h.services;
  await note(h, { kind: 'question', text: 'Now', to: ['Alice'] });
  const before = await kv.keys(NOTES_NAMESPACE);
  assert.equal(before.length, 1);
  await pruneReminders(kv, h.clock.now() + 1);
  const after = await kv.keys(NOTES_NAMESPACE);
  assert.deepEqual(after, []);
});
