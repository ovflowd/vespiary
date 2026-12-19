import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { notifications } from '#services/notifications.mjs';
import { createProject } from '#test/services.mjs';

import {
  APPROVAL_MESSAGES_NAMESPACE,
  OUTBOX_NAMESPACE,
} from '../constants.mjs';
import { deliverInbox, unconfirmedChats } from '../notification-delivery.mjs';
import { enqueueInternal, enqueueNotification } from '../outbox.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

afterEach(async () => {
  await h?.stop();
  h = null;
});

/** @param {Harness} harness */
const groups = (harness, id = 'wa') =>
  harness.sent(id).filter(item => item.type === 'group');
/** @param {Harness} harness */
const dms = (harness, id = 'wa') =>
  harness.sent(id).filter(item => item.type === 'dm');

/**
 * @param {Harness} harness
 * @param {Parameters<typeof enqueueNotification>[1]} input
 */
async function notify(harness, input) {
  await enqueueNotification(harness.services, input, {
    now: harness.clock.now(),
  });
  await harness.hub.drainOutbox();
}

describe('notifications', () => {
  it('sends an opted-in personal digest once, only while leading', async () => {
    h = await createHarness({ messaging: { web: { enabled: true } } });
    const { services, clock, hub } = h;
    const people = await services.people.list();
    const owner = people.find(p => p.name === 'Alice');
    assert.ok(owner);
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await services.requests.post({
      fromLabel: 'test',
      source: 'cli',
      text: 'choose a branch',
    });
    await services.kv.set('notification-delivery', `person:${owner.id}`, {
      action: 'delivery',
      kinds: ['request'],
      channels: ['web'],
      start: 0,
      end: 0,
    });
    h.setLeader(false);
    await deliverInbox(deps);
    const before = await services.webChat.list(owner.id);
    assert.equal(before.length, 0);
    h.setLeader(true);
    await deliverInbox(deps);
    await deliverInbox(deps);
    const after = await services.webChat.list(owner.id);
    assert.equal(after.length, 1);
  });
  it('rechecks each parked job in a web digest for history and unread counts', async () => {
    h = await createHarness({ messaging: { web: { enabled: true } } });
    const { services, clock, hub } = h;
    const { id } = await services.people.get('Carol');
    const owner = `person:${id}`;
    const actor = { by: 'test' };
    /** @param {string[]} projects - Current grants */
    const allow = projects =>
      services.people.update(id, {
        permissions: { actions: ['ask', 'request'], projects },
      });
    for (const project of ['private', 'shared']) {
      await createProject(services, project);
      const job = await services.queue.enqueue(
        { project, title: `${project} build`, prompt: 'work' },
        actor
      );
      await services.queue.park(job.id, actor);
    }
    await allow(['private', 'shared']);
    await services.kv.set('notification-delivery', owner, {
      action: 'delivery',
      kinds: ['job'],
      channels: ['web'],
      start: 0,
      end: 0,
    });
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
    const { webChat } = services;
    const initial = await webChat.list(id);
    assert.equal(initial.length, 1);
    const stored = await h.store.get(
      'SELECT text, parts FROM web_chat_messages WHERE id = ?',
      [initial[0].id]
    );
    assert.doesNotMatch(JSON.stringify(stored), /private build|shared build/);
    assert.deepEqual(initial[0].parts, []);
    assert.match(initial[0].text, /private build/);
    assert.match(initial[0].text, /shared build/);
    await allow(['shared']);
    const remaining = await webChat.list(id, { after: 0 });
    assert.equal(remaining.length, 1);
    assert.match(remaining[0].text, /shared build/);
    assert.doesNotMatch(remaining[0].text, /private build/);
    const partial = await webChat.readState(id);
    assert.equal(partial.unread, 1);
    await allow([]);
    const inbox = await notifications(
      services,
      { owner, personId: id, projectIds: [], admin: false },
      clock.now(),
      { cursor: 0, limit: 30 }
    );
    assert.deepEqual(inbox.items, []);
    const hidden = await webChat.list(id);
    const state = await webChat.readState(id);
    assert.deepEqual(hidden, []);
    assert.equal(state.unread, 0);
  });

  it('hides old unscoped web digests without hiding personal messages', async () => {
    h = await createHarness();
    const { people, webChat } = h.services;
    const { id: personId } = await people.get('Carol');
    const text = 'warning · private build · parked';
    for (const kind of /** @type {const} */ (['text', 'notice'])) {
      await webChat.append({ personId, kind, direction: 'out', text });
    }
    await webChat.append({ personId, kind: 'text', direction: 'in', text });
    await webChat.append({
      personId,
      kind: 'text',
      direction: 'out',
      text: 'hello',
    });
    const messages = await webChat.list(personId);
    assert.deepEqual(
      messages.map(m => m.text),
      [text, 'hello']
    );
    const state = await webChat.readState(personId);
    assert.equal(state.unread, 1);
  });

  it('mentions only the named people, never everyone', async () => {
    h = await createHarness();
    await notify(h, { kind: 'info', text: 'deploy finished', to: ['bob'] });
    await notify(h, { kind: 'alert', text: 'disk almost full' });
    const [first, second] = groups(h);
    assert.deepEqual(first?.mentions, [
      { platformId: PHONES.bob, name: 'Bob' },
    ]);
    assert.deepEqual(second?.mentions, []);
    assert.match(first?.text ?? '', /deploy finished/);
    assert.match(second?.text ?? '', /^\u26A0\uFE0F \*Alert\*/);
  });

  it('resolves roles and comma lists', async () => {
    h = await createHarness();
    await notify(h, {
      kind: 'info',
      text: 'x',
      to: ['role:owner,role:approver'],
    });
    assert.deepEqual(
      groups(h)[0]
        ?.mentions.map(mention => mention.name)
        .toSorted(),
      ['Alice', 'Bob']
    );
  });

  it('sends a question for someone who prefers DMs privately and tells the group', async () => {
    h = await createHarness();
    await notify(h, { kind: 'question', text: 'Which branch?', to: ['carol'] });
    const [dm] = dms(h);
    assert.equal(dm?.to, PHONES.carol);
    assert.match(dm?.text ?? '', /Which branch\?/);
    const [group] = groups(h);
    assert.doesNotMatch(group?.text ?? '', /Which branch/);
    assert.match(group?.text ?? '', /Question sent by private message/);
    assert.match(group?.text ?? '', /Sent to Carol as a private message/);
    assert.deepEqual(group?.mentions, []);
  });

  it('mixes DM and group mentions when only some prefer DMs', async () => {
    h = await createHarness();
    await notify(h, {
      kind: 'question',
      text: 'Which branch?',
      to: ['carol', 'bob'],
    });
    assert.deepEqual(
      dms(h)
        .map(dm => dm.to)
        .toSorted(),
      [PHONES.carol, PHONES.bob].toSorted()
    );
    for (const dm of dms(h)) {
      assert.match(dm.text, /Which branch/);
    }
    const [group] = groups(h);
    assert.doesNotMatch(group?.text ?? '', /Which branch/);
    assert.match(group?.text ?? '', /Also sent to Carol as a private message/);
    assert.deepEqual(group?.mentions, [
      { platformId: PHONES.bob, name: 'Bob' },
    ]);
  });

  it('falls back to a group mention when the DM is refused', async () => {
    h = await createHarness();
    h.platform().memory.refuseDm(PHONES.carol);
    await notify(h, { kind: 'question', text: 'Which branch?', to: ['carol'] });
    assert.equal(dms(h).length, 0);
    assert.doesNotMatch(groups(h)[0]?.text ?? '', /Which branch/);
    assert.deepEqual(groups(h)[0]?.mentions, [
      { platformId: PHONES.carol, name: 'Carol' },
    ]);
  });

  it('sends dm-only notices as plain text, once per person', async () => {
    h = await createHarness({
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        { id: 'wa2', platform: 'whatsapp', group: '120363000000000002@g.us' },
      ],
    });
    await notify(h, {
      kind: 'info',
      text: 'just for you',
      to: ['alice'],
      dm: true,
    });
    const all = [...dms(h, 'wa'), ...dms(h, 'wa2')];
    assert.equal(all.length, 1);
    assert.equal(all[0]?.text, 'just for you');
    assert.equal(groups(h, 'wa').length + groups(h, 'wa2').length, 0);
  });

  it('keeps a message while a channel is down and delivers it later, never twice', async () => {
    h = await createHarness({
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        { id: 'wa2', platform: 'whatsapp', group: '120363000000000002@g.us' },
      ],
    });
    h.platform('wa2').memory.failSends(1);
    await notify(h, { kind: 'alert', text: 'first' });
    assert.equal(groups(h, 'wa').length, 1);
    assert.equal(groups(h, 'wa2').length, 0);
    const keys = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(keys.length, 1);
    await h.hub.drainOutbox();
    assert.equal(groups(h, 'wa2').length, 0, 'waits for the retry time');
    h.clock.advance(61_000);
    await h.hub.drainOutbox();
    assert.equal(groups(h, 'wa').length, 1);
    assert.equal(groups(h, 'wa2').length, 1);
    const owner = await h.services.people.get('Alice');
    const thread = await h.services.webChat.list(owner.id);
    assert.equal(
      thread.length,
      1,
      'a group retry does not repeat the web notice'
    );
    const remaining = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(remaining, []);
  });

  it('drops a message nobody could take after 24 hours', async () => {
    h = await createHarness();
    h.platform().memory.failSends(1000);
    await notify(h, { kind: 'alert', text: 'lost' });
    h.clock.advance(25 * 3_600_000);
    await h.hub.drainOutbox();
    const keys = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(keys, []);
  });

  it('rate limits orchestrator chatter per channel and sends the rest later', async () => {
    h = await createHarness({ messaging: { rateLimit: { perHour: 2 } } });
    for (const text of ['one', 'two', 'three']) {
      await notify(h, { kind: 'info', text });
    }
    await notify(h, { kind: 'alert', text: 'alerts are not limited' });
    assert.deepEqual(
      groups(h).map(item => /(one|two|three|alerts)/.exec(item.text)?.[1]),
      ['one', 'two', 'alerts']
    );
    h.clock.advance(3_600_001);
    await h.hub.drainOutbox();
    assert.match(groups(h).at(-1)?.text ?? '', /three/);
  });

  it('skips progress on channels without the progress flag', async () => {
    h = await createHarness({
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP, progress: false },
        { id: 'wa2', platform: 'whatsapp', group: '120363000000000002@g.us' },
      ],
    });
    await enqueueInternal(
      h.services,
      { kind: 'progress', text: 'step' },
      h.clock.now()
    );
    await h.hub.drainOutbox();
    assert.equal(groups(h, 'wa').length, 0);
    assert.equal(groups(h, 'wa2').length, 1);
  });

  it('rejects malformed notifications', async () => {
    h = await createHarness();
    await assert.rejects(
      enqueueNotification(
        h.services,
        /** @type {any} */ ({ kind: 'shout', text: 'x' })
      ),
      {
        code: 'E_INVALID',
      }
    );
    await assert.rejects(
      enqueueNotification(
        h.services,
        /** @type {any} */ ({ kind: 'brief', text: 'x' })
      ),
      {
        code: 'E_INVALID',
      }
    );
  });

  it('never lets a notification bind itself to an approval', async () => {
    h = await createHarness();
    const approval = await h.services.approvals.create({
      kind: 'command',
      summary: 'x',
      requestedBy: 'orchestrator',
    });
    for (const input of [
      { kind: 'approval', text: 'Docs typo fix OK?' },
      { kind: 'info', text: 'Docs typo fix OK?', ref: approval.ref },
    ]) {
      await assert.rejects(
        enqueueNotification(h.services, /** @type {any} */ (input)),
        { code: 'E_INVALID' }
      );
    }
  });

  it('does not spend the hourly budget on sends that fail', async () => {
    h = await createHarness({ messaging: { rateLimit: { perHour: 2 } } });
    h.platform().memory.failSends(3);
    await notify(h, { kind: 'info', text: 'first' });
    for (let attempt = 0; attempt < 2; attempt++) {
      h.clock.advance(61_000);
      await h.hub.drainOutbox();
    }
    assert.equal(groups(h).length, 0);
    await notify(h, { kind: 'question', text: 'Which branch?' });
    h.clock.advance(61_000);
    await h.hub.drainOutbox();
    assert.deepEqual(
      groups(h).map(item => /(first|Which branch)/.exec(item.text)?.[1]),
      ['Which branch', 'first']
    );
  });

  it('keeps progress batches from using up the budget for questions', async () => {
    h = await createHarness({ messaging: { rateLimit: { perHour: 2 } } });
    for (const text of ['batch 1', 'batch 2', 'batch 3']) {
      await h.hub.notifyNow({ kind: 'progress', text });
    }
    await notify(h, { kind: 'question', text: 'Which branch?' });
    assert.equal(
      groups(h).filter(item => item.text.includes('batch')).length,
      2
    );
    assert.match(groups(h).at(-1)?.text ?? '', /Which branch\?/);
  });

  it('sends nothing once this node is no longer the leader', async () => {
    h = await createHarness();
    await h.receive({
      from: PHONES.bob,
      chatKind: 'dm',
      chatId: PHONES.bob,
      text: 'are you there?',
    });
    const [request] = await h.services.requests.listOpen();
    assert.ok(request);
    const before = h.sent().length;
    h.setLeader(false);
    await enqueueNotification(
      h.services,
      { kind: 'alert', text: 'stale' },
      { now: h.clock.now() }
    );
    await h.hub.drainOutbox();
    await h.hub.notifyNow({ kind: 'progress', text: 'stale batch' });
    await h.services.requests.reply(request.id, 'Yes.', { by: 'orchestrator' });
    await h.hub.sweepReplies();
    await h.receive({
      from: PHONES.alice,
      text: '@bot hello',
      mentionsBot: true,
    });
    assert.equal(h.sent().length, before);
    const open = await h.services.requests.listOpen();
    assert.equal(open.length, 1);
    const queued = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(queued.length, 1, 'the new leader delivers it');
    const undelivered = await h.services.requests.undeliveredReplies();
    assert.equal(undelivered.length, 1);
  });
});

describe('approval announcements', () => {
  it('announces with the ref, records the message and does not resend once decided', async () => {
    h = await createHarness();
    const approval = await h.services.approvals.create({
      kind: 'command',
      summary: 'rm -rf build',
      detail: { cwd: '/srv/demo' },
      requestedBy: 'orchestrator',
    });
    await h.settle();
    const [announcement] = groups(h);
    assert.ok(announcement);
    assert.match(announcement.text, /^\u{1F510} \*Approval needed\*/u);
    assert.match(announcement.text, new RegExp(`yes ${approval.ref}`));
    assert.match(
      announcement.text,
      new RegExp(`_ref ${approval.ref} \\u00B7 \\d\\d:\\d\\d UTC_$`)
    );
    assert.deepEqual(
      announcement.mentions.map(mention => mention.name).toSorted(),
      ['Alice', 'Bob']
    );
    const found = await h.services.approvals.findByMessage(
      'wa',
      announcement.messageId
    );
    assert.equal(found?.id, approval.id);
  });

  it('keeps backticks inside the code span and says how much of a long command is cut', async () => {
    h = await createHarness();
    const command = `echo \`id\` && ${'x'.repeat(400)}`;
    await h.services.approvals.create({
      kind: 'command',
      summary: 'run it',
      detail: { command },
      requestedBy: 'orchestrator',
    });
    await h.settle();
    const [announcement] = groups(h);
    assert.ok(announcement);
    const line =
      announcement.text.split('\n').find(item => item.includes('command:')) ??
      '';
    assert.match(
      line,
      /^- command: `echo \u02CBid\u02CB && x+` … \(\+\d+ more characters\)$/u
    );
    assert.match(
      line,
      new RegExp(`\\+${command.length - 300} more characters`)
    );
  });

  it('drops a queued announcement whose approval was decided before delivery', async () => {
    h = await createHarness();
    h.platform().memory.failSends(1);
    const approval = await h.services.approvals.create({
      kind: 'command',
      summary: 'x',
      requestedBy: 'orchestrator',
    });
    await h.settle();
    await h.services.approvals.decide(approval.ref, {
      approve: true,
      by: 'Alice',
      via: 'web',
      roles: ['owner'],
    });
    h.clock.advance(61_000);
    await h.settle();
    assert.equal(
      groups(h).filter(item => item.text.includes('Approval needed')).length,
      0
    );
    const keys = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(keys, []);
  });

  it('posts decisions taken elsewhere and expiries as replies to the announcement', async () => {
    const harness = await createHarness();
    h = harness;
    const first = await h.services.approvals.create({
      kind: 'command',
      summary: 'a',
      requestedBy: 'orchestrator',
    });
    const second = await h.services.approvals.create({
      kind: 'command',
      summary: 'b',
      requestedBy: 'orchestrator',
    });
    await h.settle();
    const announcementOf = (/** @type {string} */ ref) =>
      groups(harness).find(item => item.text.includes(`yes ${ref}`))?.messageId;
    await h.services.approvals.decide(first.ref, {
      approve: true,
      by: 'Alice',
      via: 'web',
      roles: ['owner'],
    });
    h.clock.advance(3_600_000);
    await h.services.approvals.expireDue();
    await h.settle();
    const decided = groups(h).find(item =>
      item.text.includes(`Ref \`${first.ref}\` was approved by Alice via web`)
    );
    assert.equal(decided?.replyTo, announcementOf(first.ref));
    const expired = groups(h).find(item =>
      item.text.includes(`Ref \`${second.ref}\` expired`)
    );
    assert.equal(expired?.replyTo, announcementOf(second.ref));
    const maps = await h.services.kv.keys(APPROVAL_MESSAGES_NAMESPACE);
    assert.deepEqual(
      maps,
      [],
      "an approval's message map goes once its outcome is posted"
    );
  });

  it('tells the other channels about a decision taken in chat, not the one it was taken in', async () => {
    const harness = await createHarness({
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        { id: 'wa2', platform: 'whatsapp', group: '120363000000000002@g.us' },
      ],
    });
    h = harness;
    const approval = await h.services.approvals.create({
      kind: 'command',
      summary: 'a',
      requestedBy: 'orchestrator',
    });
    await h.settle();
    await h.receive({ from: PHONES.alice, text: `yes ${approval.ref}` });
    await h.settle();
    const outcome = (/** @type {string} */ id) =>
      groups(harness, id).filter(item => item.text.includes('was approved'));
    assert.equal(outcome('wa').length, 0);
    assert.equal(outcome('wa2').length, 1);
    assert.match(
      outcome('wa2')[0]?.text ?? '',
      /approved by Alice via whatsapp:wa\b/
    );
  });

  it('does not repeat decisions taken in chat', async () => {
    h = await createHarness();
    const approval = await h.services.approvals.create({
      kind: 'command',
      summary: 'a',
      requestedBy: 'orchestrator',
    });
    await h.settle();
    await h.receive({ from: PHONES.alice, text: `yes ${approval.ref}` });
    await h.settle();
    assert.equal(
      groups(h).filter(item => item.text.includes('was approved')).length,
      0
    );
  });
});

describe('reply relay', () => {
  it('answers a group request in the group, mentioning only the asker and quoting their message', async () => {
    h = await createHarness();
    await h.receive({
      from: PHONES.carol,
      text: '@bot status of #12?',
      mentionsBot: true,
    });
    const [request] = await h.services.requests.listOpen();
    assert.ok(request);
    const original = h
      .platform()
      .memory.sent.find(item => item.type === 'react');
    await h.services.requests.reply(request.id, 'It merged an hour ago.', {
      by: 'orchestrator',
    });
    await h.hub.sweepReplies();
    await h.hub.sweepReplies();
    const replies = groups(h).filter(item => item.text.includes('It merged'));
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0]?.mentions, [
      { platformId: PHONES.carol, name: 'Carol' },
    ]);
    assert.equal(
      replies[0]?.replyTo,
      original?.type === 'react' ? original.messageId : undefined
    );
    const undelivered = await h.services.requests.undeliveredReplies();
    assert.equal(undelivered.length, 0);
  });

  it('answers a DM privately', async () => {
    h = await createHarness();
    await h.receive({
      from: PHONES.bob,
      chatKind: 'dm',
      chatId: PHONES.bob,
      text: 'are you there?',
    });
    const [request] = await h.services.requests.listOpen();
    assert.ok(request);
    await h.services.requests.reply(request.id, 'Yes.', { by: 'orchestrator' });
    await h.hub.sweepReplies();
    const answer = dms(h).at(-1);
    assert.equal(answer?.to, PHONES.bob);
    assert.equal(answer?.text, 'Yes.');
    assert.equal(groups(h).length, 0);
  });

  it('retries while the channel is down', async () => {
    h = await createHarness();
    await h.receive({ from: PHONES.bob, text: 'ping', mentionsBot: true });
    const [request] = await h.services.requests.listOpen();
    assert.ok(request);
    h.platform().memory.setStatus('connecting');
    await h.services.requests.reply(request.id, 'pong', { by: 'orchestrator' });
    await h.hub.sweepReplies();
    assert.equal(groups(h).length, 0);
    h.platform().memory.setStatus('connected');
    await h.hub.sweepReplies();
    assert.equal(groups(h).length, 1);
  });

  it('drops a reply the platform refuses for good and still answers the others', async () => {
    h = await createHarness();
    await h.receive({
      from: PHONES.carol,
      chatKind: 'dm',
      chatId: PHONES.carol,
      text: 'question one',
    });
    await h.receive({
      from: PHONES.bob,
      chatKind: 'dm',
      chatId: PHONES.bob,
      text: 'question two',
    });
    const requests = await h.services.requests.listOpen();
    const byPerson = (/** @type {string} */ text) =>
      requests.find(request => request.text.includes(text));
    h.platform().memory.refuseDm(PHONES.carol);
    await h.services.requests.reply(
      /** @type {any} */ (byPerson('question one')).id,
      'one',
      { by: 'orchestrator' }
    );
    h.clock.advance(1000);
    await h.services.requests.reply(
      /** @type {any} */ (byPerson('question two')).id,
      'two',
      { by: 'orchestrator' }
    );
    await h.hub.sweepReplies();
    assert.deepEqual(
      dms(h).map(item => item.to),
      [PHONES.bob]
    );
    const undelivered = await h.services.requests.undeliveredReplies();
    assert.equal(undelivered.length, 0);
  });

  it('holds back only the chat whose send failed', async () => {
    h = await createHarness();
    await h.receive({
      from: PHONES.carol,
      chatKind: 'dm',
      chatId: PHONES.carol,
      text: 'question one',
    });
    await h.receive({
      from: PHONES.bob,
      text: '@bot question two',
      mentionsBot: true,
    });
    const requests = await h.services.requests.listOpen();
    const byText = (/** @type {string} */ text) =>
      requests.find(request => request.text.includes(text));
    h.platform().memory.setStatus('connecting');
    await h.services.requests.reply(
      /** @type {any} */ (byText('question one')).id,
      'one',
      { by: 'orchestrator' }
    );
    h.clock.advance(1000);
    await h.services.requests.reply(
      /** @type {any} */ (byText('question two')).id,
      'two',
      { by: 'orchestrator' }
    );
    await h.hub.sweepReplies();
    h.platform().memory.setStatus('connected');
    h.platform().memory.failSends(1);
    await h.hub.sweepReplies();
    assert.equal(dms(h).length, 0);
    assert.equal(groups(h).length, 1);
    await h.hub.sweepReplies();
    assert.equal(dms(h).length, 1);
  });

  it('leaves replies to non-chat requests alone', async () => {
    h = await createHarness();
    const request = await h.services.requests.post({
      text: 'from the web',
      source: 'web',
      fromLabel: 'Alice',
    });
    await h.services.requests.reply(request.id, 'ok', { by: 'orchestrator' });
    await h.hub.sweepReplies();
    assert.equal(h.sent().length, 0);
    const undelivered = await h.services.requests.undeliveredReplies();
    assert.equal(undelivered.length, 1);
  });
});

describe('channel supervision', () => {
  it('restarts a channel in error on connect', async () => {
    h = await createHarness();
    const first = h.platform();
    first.memory.setStatus('error', 'getaddrinfo EAI_AGAIN');
    await h.hub.connect('wa');
    assert.notEqual(h.platform(), first);
    assert.equal(h.hub.describe('wa').status, 'connected');
  });

  it('answers groups, members and test with the status of a channel that is not connected', async () => {
    h = await createHarness();
    h.platform().memory.setStatus('error', 'getaddrinfo EAI_AGAIN');
    const harness = h;
    for (const call of [
      () => harness.hub.groups('wa'),
      () => harness.hub.members('wa'),
      () => harness.hub.test('wa'),
    ]) {
      await assert.rejects(call(), {
        code: 'E_UNAVAILABLE',
        message: /wa is in error \(getaddrinfo EAI_AGAIN\): reconnect it/,
      });
    }
  });

  it('restarts a channel in error by itself, with backoff', async () => {
    h = await createHarness();
    const first = h.platform();
    first.memory.setStatus('error', 'polling stopped');
    await h.hub.supervise();
    assert.equal(h.platform(), first, 'not before the backoff');
    h.clock.advance(31_000);
    await h.hub.supervise();
    assert.notEqual(h.platform(), first);
    assert.equal(h.hub.describe('wa').status, 'connected');
  });

  it('leaves a channel an admin disconnected alone', async () => {
    h = await createHarness();
    await h.hub.disconnect('wa');
    const stopped = h.platform();
    h.clock.advance(3_600_000);
    await h.hub.supervise();
    assert.equal(h.platform(), stopped);
    assert.equal(h.hub.describe('wa').status, 'stopped');
  });
});

describe('private delivery', () => {
  it('pins a person named owner across a rename and alias reuse', async () => {
    h = await createHarness();
    const original = await h.services.people.create({ name: 'owner' });
    await enqueueNotification(
      h.services,
      { text: 'private', dm: true, to: ['owner'] },
      { now: h.clock.now() }
    );
    await h.services.people.update(original.id, { name: 'Else' });
    const other = await h.services.people.create({ name: 'owner' });
    await h.hub.drainOutbox();
    const threadBefore = await h.services.webChat.list(original.id);
    assert.equal(threadBefore[0]?.text, 'private');
    const otherThread = await h.services.webChat.list(other.id);
    assert.deepEqual(otherThread, []);
    assert.deepEqual(dms(h), []);
  });
  it('scrubs synthetic credentials before storage and limits announcement fields', async () => {
    h = await createHarness();
    const marker = 'ghp_SYNTHETIC123456789';
    const { id } = await enqueueNotification(
      h.services,
      { text: marker, to: ['Alice'], dm: true },
      { now: h.clock.now() }
    );
    const stored = await h.services.kv.get(OUTBOX_NAMESPACE, id);
    assert.ok(!JSON.stringify(stored).includes(marker));
    const approval = await h.services.approvals.create({
      requestedBy: 'bot',
      kind: 'command',
      summary: marker,
      detail: { command: marker, extra: 'privateField' },
    });
    assert.ok(!JSON.stringify(approval).includes(marker));
    await h.settle();
    assert.doesNotMatch(JSON.stringify(h.sent('wa')), /SYNTHETIC|privateField/);
  });
  it('budgets explicit web DMs, exempts alerts and retries once', async () => {
    h = await createHarness({ messaging: { rateLimit: { perHour: 1 } } });
    const person = await h.services.people.create({ name: 'WebOnly' });
    for (const text of ['one', 'two', 'alert']) {
      await notify(h, {
        text,
        kind: text === 'alert' ? 'alert' : 'info',
        dm: true,
        to: ['WebOnly'],
      });
    }
    const thread = () => h?.services.webChat.list(person.id);
    const initial = await thread();
    assert.equal(initial?.length, 2);
    h.clock.advance(3600001);
    await h.hub.drainOutbox();
    const later = await thread();
    assert.equal(later?.at(-1)?.text, 'two');
  });
  it('refuses chat decisions by the requester even after renaming', async () => {
    h = await createHarness();
    const person = await h.services.people.get('Alice');
    const approval = await h.services.approvals.create({
      kind: 'test',
      requestedBy: 'old label',
      requesterId: person.id,
      summary: 'self',
    });
    await h.settle();
    for (const answer of ['yes', 'no']) {
      await h.receive({
        from: PHONES.alice,
        text: `${answer} ${approval.ref}`,
      });
      const pending = await h.services.approvals.get(approval.id);
      assert.equal(pending.state, 'pending');
    }
  });
});

for (const change of [
  'none',
  'opt out',
  'unlink',
  'restrict projects',
  'unverified',
  'group',
]) {
  it(`rechecks private digest destinations and scope: ${change}`, async () => {
    h = await createHarness({
      channels: [
        {
          id: 'tg',
          platform: 'telegram',
          secrets: { botToken: '123:abc' },
          group: '-100123',
        },
        {
          id: 'dc',
          platform: 'discord',
          secrets: { botToken: 'mock' },
          group: '123456789012345678',
        },
      ],
    });
    const { services, clock, hub } = h;
    const person = await services.people.get('Bob');
    const owner = `person:${person.id}`;
    const telegram = change === 'group' ? '-100123' : '456';
    for (const [channel, from, chatId] of /** @type {const} */ ([
      ['tg', telegram, telegram],
      ['dc', '789', '123'],
    ])) {
      if (change === 'unverified' && channel === 'tg') {
        await services.people.link(person.id, 'telegram', from);
        continue;
      }
      const { code } = await services.people.createLinkCode(person.id);
      await h.receive(
        { from, chatKind: 'dm', chatId, text: `/link ${code}` },
        channel
      );
      h.sent(channel).length = 0;
    }
    const pending = await unconfirmedChats(services, person.id);
    assert.deepEqual(
      pending,
      ['unverified', 'group'].includes(change) ? ['telegram'] : []
    );
    await createProject(services, 'restricted');
    const job = await services.queue.enqueue(
      { project: 'restricted', title: 'private', prompt: 'work' },
      { by: 'test' }
    );
    await services.approvals.create({
      jobId: job.id,
      kind: 'shell',
      summary: 'private',
      requestedBy: 'test',
      timeoutSec: 60,
    });
    const prefs = {
      action: 'delivery',
      kinds: ['approval'],
      channels: ['telegram', 'discord'],
      start: 0,
      end: 0,
    };
    await services.kv.set('notification-delivery', owner, prefs);
    const platform = h.platform('tg');
    const send = platform.sendDm.bind(platform);
    platform.sendDm = async message => {
      const result = await send(message);
      if (change === 'opt out') {
        await services.kv.set('notification-delivery', owner, {
          ...prefs,
          channels: [],
        });
      }
      if (change === 'unlink') {
        await services.people.unlink(person.id, 'discord', '789');
        await services.people.link(person.id, 'discord', '789');
      }
      if (change === 'restrict projects') {
        await services.people.update(person.id, {
          permissions: { actions: ['approve'], projects: [] },
        });
      }
      return result;
    };
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
    const refused = change === 'group' || change === 'unverified';
    assert.deepEqual(
      dms(h, 'tg').map(m => m.to),
      refused ? [] : ['456']
    );
    assert.deepEqual(
      dms(h, 'dc').map(m => m.to),
      refused || change === 'none' ? ['789'] : []
    );
  });
}
