import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';

import { backfill } from '#store/migrations/024_notification_roles.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { enqueueNotification } from '../outbox.mjs';
import { createHarness } from './fixtures/harness.mjs';

/** @type {import('./fixtures/harness.mjs').Harness} */
let h;
afterEach(async () => h?.stop());

it('rechecks each role before delivery, history and unread counts while retaining named access', async () => {
  h = await createHarness();
  const { people, webChat } = h.services;
  const person = await people.create({
    name: 'Reader',
    roles: ['owner', 'approver'],
  });
  const queue = async () => {
    for (const to of [
      ['role:approver'],
      ['role:owner', 'Bob'],
      ['Reader', 'role:owner'],
    ]) {
      await enqueueNotification(
        h.services,
        { to, text: to.join(','), dm: true },
        { now: h.clock.now() }
      );
    }
  };
  await queue();
  await h.hub.drainOutbox();
  const before = await webChat.readState(person.id);
  assert.equal(before.unread, 3);
  await queue();
  await people.update(person.id, { roles: ['member'] });
  await h.hub.drainOutbox();
  const rows = await webChat.list(person.id);
  assert.deepEqual(
    rows.map(row => row.text),
    ['Reader,role:owner', 'Reader,role:owner']
  );
  const after = await webChat.readState(person.id);
  assert.equal(after.unread, 2);
});

it('pins legacy DMs at migration, keeps private questions neutral and quarantines unknown or broken rows', async () => {
  h = await createHarness();
  const { kv, people } = h.services;
  for (const [key, name] of [
    ['question', 'Carol'],
    ['direct', 'Alice'],
    ['unknown', 'Missing'],
  ]) {
    await kv.set(OUTBOX_NAMESPACE, String(key), {
      createdAt: h.clock.now(),
      attempts: 0,
      retryAt: 0,
      done: [],
      message: {
        kind: 'question',
        text: 'PRIVATE',
        to: [name],
        dm: key === 'direct',
      },
    });
  }
  await kv.set(OUTBOX_NAMESPACE, 'broken', null);
  await h.store.run(
    "UPDATE kv SET value = 'sealed:bad' WHERE namespace = ? AND key = 'broken'",
    [OUTBOX_NAMESPACE]
  );
  await backfill(h.store);
  const alice = await people.get('Alice');
  await people.update(alice.id, { name: 'Renamed' });
  await people.create({ name: 'Alice' });
  await h.hub.drainOutbox();
  const sent = h.sent();
  assert.equal(
    sent.filter(item => item.type === 'dm' && item.text.includes('PRIVATE'))
      .length,
    2
  );
  assert.equal(sent.filter(item => item.type === 'group').length, 1);
  assert.ok(
    !sent.some(item => item.type === 'group' && item.text.includes('PRIVATE'))
  );
  const recovery = await kv.keys('messaging-outbox-recovery');
  assert.deepEqual(recovery.toSorted(), ['broken', 'unknown']);
  const kept = await kv.keys(OUTBOX_NAMESPACE);
  assert.deepEqual(kept.toSorted(), ['broken', 'unknown']);
});

it('scrubs headers and embedded JSON and rejects a GitHub token session id', async () => {
  h = await createHarness();
  const input = {
    kind: 'command',
    requestedBy: 'bot',
    detail: { nested: [`session_ghp_${'a'.repeat(36)}`] },
    summary:
      'payload {"password":"SYNTHETIC JSON"} tail\nX-API-Key: SYNTHETIC123\napi-key: SYNTHETIC456\nAuthorization: Custom SYNTHETIC789\nCookie: sid=SYNTHETIC999\n  SYNTHETIC folded',
  };
  const result = await h.services.approvals.create(input);
  assert.doesNotMatch(result.summary, /SYNTHETIC/);
  assert.match(result.summary, /tail/);
  assert.deepEqual(result.detail, { nested: ['session_[redacted]'] });
  await assert.rejects(
    h.services.approvals.create({
      ...input,
      sessionId: 'ghp_SYNTHETIC123456789',
    })
  );
});

it('charges explicit app DMs, refunds failed sends and exempts alerts', async () => {
  h = await createHarness({ messaging: { rateLimit: { perHour: 1 } } });
  h.platform().memory.failSends(1);
  for (const text of ['failed', 'one', 'two', 'alert']) {
    await enqueueNotification(
      h.services,
      {
        to: ['Alice'],
        dm: true,
        text,
        kind: text === 'alert' ? 'alert' : 'info',
      },
      { now: h.clock.now() }
    );
    await h.hub.drainOutbox();
  }
  assert.equal(h.sent().length, 2);
  const dms = h.sent().filter(item => item.type === 'dm');
  assert.match(dms[0]?.text ?? '', /one/);
  assert.match(dms[1]?.text ?? '', /alert/);
  h.clock.advance(3600001);
  await h.hub.drainOutbox();
  assert.equal(h.sent().length, 3);
});

it('quarantines explicit legacy DMs without a pinned audience even after migration', async () => {
  h = await createHarness();
  const { kv, people } = h.services;
  const gone = await people.create({ name: 'Gone' });
  for (const key of ['empty', 'sealed', 'deleted']) {
    await kv.set(
      OUTBOX_NAMESPACE,
      key,
      {
        createdAt: h.clock.now(),
        attempts: 0,
        retryAt: 0,
        done: [],
        message: {
          text: 'legacy private',
          dm: true,
          to: [key === 'deleted' ? 'Gone' : 'Alice'],
          ...(key === 'empty' ? { recipientIds: [] } : {}),
        },
      },
      { encrypt: key === 'sealed' }
    );
  }
  await backfill(h.store);
  await people.remove(gone.id);
  await h.hub.drainOutbox();
  for (const key of ['empty', 'sealed', 'deleted']) {
    const held = await kv.get('messaging-outbox-recovery', key);
    assert.equal(held, 'audience');
    const kept = await kv.get(OUTBOX_NAMESPACE, key);
    assert.equal(kept.message.text, 'legacy private');
  }
  assert.deepEqual(h.sent(), []);
});

it('rejects unknown all and none selectors', async () => {
  h = await createHarness();
  for (const selector of ['all', 'none']) {
    await assert.rejects(
      enqueueNotification(h.services, { text: 'private', to: [selector] }),
      { code: 'E_NOT_FOUND' }
    );
  }
});

it('scrubs spaced and quoted credentials before persistence and approval rendering', async () => {
  h = await createHarness();
  const text = `password = demo123 token abcdefghijklmnop password="demo secret phrase" passwd = 'demo more words' tail "token":"demo123" authorization abcdefghijklmnop`;
  const leaked = /demo|secret phrase|more words|abcdefghijklmnop/;
  const { id } = await enqueueNotification(
    h.services,
    { text, to: ['Alice'], dm: true },
    { now: h.clock.now() }
  );
  const stored = await h.services.kv.get(OUTBOX_NAMESPACE, id);
  assert.doesNotMatch(stored.message.text, leaked);
  assert.match(stored.message.text, /tail/);
  const approval = await h.services.approvals.create({
    requestedBy: 'bot',
    kind: 'command',
    summary: 'Review',
    detail: { command: text },
  });
  assert.doesNotMatch(JSON.stringify(approval.detail), leaked);
  await h.settle();
  const rendered = h
    .sent()
    .filter(item => item.type === 'group')
    .map(item => item.text)
    .join('');
  assert.match(rendered, /tail/);
  assert.doesNotMatch(rendered, leaked);
});
