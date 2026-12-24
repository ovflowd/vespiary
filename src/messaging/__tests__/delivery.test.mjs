import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, it } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import { App } from '@slack/bolt';
import * as Discord from 'discord.js';
import { Bot as GrammyBot } from 'grammy';

import { unavailable } from '#core/errors.mjs';
import { createLogger } from '#core/logger.mjs';
import { deliverySchema, notifications } from '#services/notifications.mjs';
import { createProject } from '#test/services.mjs';
import { countTurns, slowReads } from '#test/turns.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import {
  APPROVAL_MESSAGES_NAMESPACE,
  OUTBOX_NAMESPACE,
} from '../constants.mjs';
import { deliverInbox, unconfirmedChats } from '../notification-delivery.mjs';
import { enqueueInternal, enqueueNotification } from '../outbox.mjs';
import {
  EventEmitter,
  platformOptions,
} from '../platforms/__tests__/fixtures/fakes.mjs';
import { createPlatform as discordPlatform } from '../platforms/discord.mjs';
import { createPlatform as slackPlatform } from '../platforms/slack.mjs';
import { createPlatform as telegramPlatform } from '../platforms/telegram.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

const { Events, GatewayIntentBits, Partials } = Discord;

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
  it('lets other work run between the inboxes of a digest', async () => {
    h = await createHarness({ messaging: { web: { enabled: true } } });
    const { services, clock, hub } = h;
    // Only an admin's inbox reads files, which pauses by itself.
    for (const name of ['Aaron', 'Berta', 'Carla', 'Dora']) {
      const person = await services.people.create({ name, roles: ['member'] });
      await services.kv.set('notification-delivery', `person:${person.id}`, {
        action: 'delivery',
        kinds: ['activity'],
        channels: ['web'],
        start: 0,
        end: 0,
      });
    }
    const log = createLogger({ level: 'silent' });
    h.setLeader(true);
    slowReads(h.store, 2);
    const turns = await countTurns(() =>
      deliverInbox({ services, clock, hub, log })
    );
    assert.ok(turns >= 3, `only ${turns} turns for 4 inboxes`);
  });

  for (const malformed of [false, true]) {
    it(`sends a Terms digest once while leading (invalid neighboring preference ${malformed})`, async () => {
      h = await createHarness({ messaging: { web: { enabled: true } } });
      const { services, clock, hub } = h;
      if (malformed) {
        const other = await services.people.create({
          name: 'Aaron',
          roles: ['owner'],
        });
        await services.kv.set('notification-delivery', `person:${other.id}`, {
          kinds: ['unknown'],
          channels: ['web'],
        });
      }
      const people = await services.people.list();
      const owner = people.find(p => p.name === 'Alice');
      assert.ok(owner);
      const deps = {
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      };
      const account = await services.accounts.create({
        label: 'daily',
        provider: 'copilot',
        authKind: 'cli_login',
      });
      await services.accounts.ready('copilot', account.id);
      await services.requests.post({
        fromLabel: 'test',
        source: 'cli',
        text: 'choose a branch',
      });
      await services.kv.set('notification-delivery', `person:${owner.id}`, {
        action: 'delivery',
        kinds: ['request', 'terms'],
        channels: ['web'],
        start: 0,
        end: 0,
      });
      /** @type {unknown[]} */
      const heard = [];
      h.events.on('webchat.message', event => heard.push(event.data));
      h.setLeader(false);
      await deliverInbox(deps);
      assert.deepEqual(heard, []);
      h.setLeader(true);
      await deliverInbox(deps);
      await deliverInbox(deps);
      assert.deepEqual(
        heard.map(data => /** @type {any} */ (data).personId),
        [owner.id]
      );
      // The access-checked digest stores item keys, never a rendered inbox.
      const chat = await services.webChat.list(owner.id);
      assert.equal(chat.length, 1);
      const { items } = await notifications(
        services,
        { owner: `person:${owner.id}`, projectIds: null, admin: true },
        clock.now(),
        { cursor: 0, limit: 500 }
      );
      const terms = items.find(
        row => row.title === 'Review GitHub Copilot terms'
      );
      assert.ok(terms);
      const sent = await services.kv.get(
        'notification-sent',
        `person:${owner.id}:web`
      );
      assert.ok(sent.includes(terms.key));
    });
  }

  it('delivers outstanding terms reviews once and clears them for every owner after a shared receipt', async () => {
    h = await createHarness({ messaging: { web: { enabled: true } } });
    const { services, clock, hub } = h;
    const alice = await services.people.get('Alice');
    const second = await services.people.create({
      name: 'Second',
      roles: ['owner'],
    });
    await services.kv.set('integration.terms', 'whatsapp:wa', {
      version: TERMS.whatsapp.version,
    });
    const account = await services.accounts.create({
      label: 'daily',
      provider: 'copilot',
      authKind: 'cli_login',
    });
    await services.accounts.ready('copilot', account.id);
    for (const person of [alice, second]) {
      await services.kv.set('notification-delivery', `person:${person.id}`, {
        action: 'delivery',
        kinds: ['terms'],
        channels: ['web'],
        start: 0,
        end: 0,
      });
    }
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await deliverInbox(deps);
    await deliverInbox(deps);
    for (const person of [alice, second]) {
      const messages = await services.webChat.list(person.id);
      assert.equal(messages.length, 1);
      assert.match(messages[0].text, /Review GitHub Copilot terms/);
      const sent = await services.kv.get(
        'notification-sent',
        `person:${person.id}:web`
      );
      assert.equal(sent.length, 1);
    }
    await services.kv.set('integration.terms', `copilot:${account.id}`, {
      version: TERMS.copilot.version,
    });
    for (const person of [alice, second]) {
      const history = await services.webChat.list(person.id);
      assert.deepEqual(history, []);
      const unread = await services.webChat.readState(person.id);
      assert.equal(unread.unread, 0);
    }
  });

  for (const kind of ['terms', 'unknown']) {
    it(`continues digest sweeps after a stored ${kind} preference`, async () => {
      h = await createHarness({
        people: false,
        messaging: { web: { enabled: true } },
      });
      const { services, clock, hub } = h;
      for (const name of ['First', 'Second']) {
        await services.people.create({ name, roles: ['owner'] });
      }
      const [first, second] = await services.people.list();
      await services.requests.post({
        fromLabel: 'test',
        source: 'cli',
        text: 'Can I have the API key?',
      });
      const preferences = {
        action: 'delivery',
        kinds: [kind],
        channels: ['web'],
        start: 0,
        end: 0,
      };
      await services.kv.set(
        'notification-delivery',
        `person:${first.id}`,
        preferences
      );
      await services.kv.set('notification-delivery', `person:${second.id}`, {
        ...preferences,
        kinds: ['request'],
      });
      const deps = {
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      };
      await deliverInbox(deps);
      await deliverInbox(deps);
      const messages = await services.webChat.list(second.id);
      assert.equal(messages.length, 1);
      assert.equal(
        deliverySchema.safeParse(preferences).success,
        kind === 'terms'
      );
    });
  }

  it('accepts all twelve delivery kinds from existing preferences', () => {
    const kinds = [
      'job',
      'request',
      'approval',
      'security',
      'update',
      'account',
      'node',
      'usage',
      'alert',
      'store',
      'doctor',
      'terms',
    ];
    const preferences = {
      action: 'delivery',
      channels: ['web'],
      start: 0,
      end: 0,
      kinds,
    };
    assert.deepEqual(deliverySchema.parse(preferences), preferences);
    assert.equal(
      deliverySchema.safeParse({
        ...preferences,
        kinds: [...kinds, 'job', 'job', 'job'],
      }).success,
      false
    );
  });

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
      text: 'Can I have the API key?',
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
  it('delivers appended advisories and retains older digest lines through reordering', async () => {
    h = await createHarness({ messaging: { web: { enabled: true } } });
    const { services, clock, hub } = h;
    const owner = await services.people.get('Alice');
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await services.nodes.register({
      id: 'advisory-node',
      name: 'Worker',
      role: 'member',
      version: '1',
    });
    await services.kv.set('notification-delivery', `person:${owner.id}`, {
      action: 'delivery',
      kinds: ['security'],
      channels: ['web'],
      start: 0,
      end: 0,
    });
    const report = (/** @type {string[]} */ ids) =>
      services.kv.set('updates', 'report:advisory-node', {
        checkedAt: clock.now(),
        items: [
          {
            id: 'agent:a',
            label: 'CLI',
            installed: '1',
            latest: '1',
            state: 'current',
            advisories: ids.map(id => ({ id })),
          },
        ],
      });
    const first = 'CVE-2026-1001';
    const second = 'CVE-2026-1002';
    await report([first]);
    await deliverInbox(deps);
    const scope = {
      person: owner,
      owner: `person:${owner.id}`,
      recipientId: owner.id,
      projectIds: null,
      admin: true,
    };
    const page = { kind: 'security', cursor: 0, limit: 10 };
    const inbox = await notifications(services, scope, clock.now(), page);
    await notifications(services, scope, clock.now(), {
      ...page,
      change: { action: 'read', key: inbox.items[0].key },
    });
    await report([first, second]);
    await deliverInbox(deps);
    const afterAppend = await services.webChat.list(owner.id);
    assert.equal(afterAppend.length, 2);
    await report([second, first]);
    await deliverInbox(deps);
    const history = await services.webChat.list(owner.id);
    assert.deepEqual(
      history.map(row => row.text),
      [
        `critical · ${first} · Worker · CLI 1`,
        `critical · ${second} · Worker · CLI 1`,
      ]
    );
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
      const row = await webChat.append({
        personId,
        kind,
        direction: 'out',
        text,
      });
      await h.store.run(
        'UPDATE web_chat_messages SET required_projects = NULL WHERE id = ?',
        [row.id]
      );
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

  it('sends addressed and system notifications to their eligible people only', async () => {
    h = await createHarness();
    await notify(h, { kind: 'info', text: 'deploy finished', to: ['bob'] });
    await notify(h, { kind: 'alert', text: 'disk almost full' });
    assert.deepEqual(
      dms(h).map(note => note.to),
      [PHONES.bob, PHONES.alice]
    );
    assert.match(dms(h)[0]?.text ?? '', /deploy finished/);
    assert.deepEqual(groups(h), []);
  });

  it('resolves roles and comma lists', async () => {
    h = await createHarness();
    await notify(h, {
      kind: 'info',
      text: 'x',
      to: ['role:owner,role:approver'],
    });
    assert.deepEqual(
      dms(h)
        .map(note => note.to)
        .toSorted(),
      [PHONES.alice, PHONES.bob]
    );
  });

  it('keeps questions private even when the recipient refuses DMs', async () => {
    h = await createHarness();
    h.platform().memory.refuseDm(PHONES.carol);
    await notify(h, {
      kind: 'question',
      text: 'Which branch?',
      to: ['carol', 'bob'],
    });
    assert.deepEqual(
      dms(h).map(note => note.to),
      [PHONES.bob]
    );
    assert.deepEqual(groups(h), []);
  });

  it('sends a question privately and tells no group', async () => {
    h = await createHarness();
    await notify(h, { kind: 'question', text: 'Which branch?', to: ['carol'] });
    const [dm] = dms(h);
    assert.equal(dm?.to, PHONES.carol);
    assert.match(dm?.text ?? '', /Which branch\?/);
    assert.equal(dms(h).length, 1);
    assert.deepEqual(groups(h), [], 'no group is told a private question');
    assert.ok(
      !h
        .sent()
        .some(item => /private message/i.test('text' in item ? item.text : '')),
      'the group-era hint that a question went private is gone with groups'
    );
  });

  it('sends a mixed audience one private message each, without group mentions', async () => {
    h = await createHarness();
    await notify(h, {
      kind: 'question',
      text: 'Which branch?',
      to: ['carol', 'bob'],
    });
    assert.deepEqual(
      dms(h)
        .map(note => note.to)
        .toSorted(),
      [PHONES.carol, PHONES.bob].toSorted()
    );
    for (const note of dms(h)) {
      assert.match(note.text, /Which branch/);
    }
    assert.deepEqual(groups(h), []);
    assert.ok(
      h.sent().every(item => !('mentions' in item) || !item.mentions?.length),
      'nobody is mentioned in a shared chat'
    );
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

  it('retries private delivery once the route recovers', async () => {
    h = await createHarness({ messaging: { web: { enabled: false } } });
    h.platform().memory.failSends(1);
    await notify(h, { kind: 'alert', text: 'first' });
    assert.equal(dms(h).length, 0);
    const keys = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(keys.length, 1);
    await h.hub.drainOutbox();
    assert.equal(dms(h).length, 0, 'waits for the retry time');
    h.clock.advance(61_000);
    await h.hub.drainOutbox();
    assert.equal(dms(h).length, 1);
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
      dms(h).map(item => /(one|two|three|alerts)/.exec(item.text)?.[1]),
      ['one', 'two', 'alerts']
    );
    h.clock.advance(3_600_001);
    await h.hub.drainOutbox();
    assert.match(dms(h).at(-1)?.text ?? '', /three/);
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
    assert.equal(dms(h, 'wa').length, 0);
    assert.equal(dms(h, 'wa2').length, 1);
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
    h = await createHarness({
      messaging: { web: { enabled: false }, rateLimit: { perHour: 2 } },
    });
    h.platform().memory.failSends(3);
    await notify(h, { kind: 'info', text: 'first' });
    for (let attempt = 0; attempt < 2; attempt++) {
      h.clock.advance(61_000);
      await h.hub.drainOutbox();
    }
    assert.equal(dms(h).length, 0);
    await notify(h, { kind: 'question', text: 'Which branch?' });
    h.clock.advance(61_000);
    await h.hub.drainOutbox();
    assert.deepEqual(
      dms(h).map(item => /(first|Which branch)/.exec(item.text)?.[1]),
      ['Which branch', 'first']
    );
  });

  it('keeps progress batches from using up the budget for questions', async () => {
    h = await createHarness({ messaging: { rateLimit: { perHour: 2 } } });
    for (const text of ['batch 1', 'batch 2', 'batch 3']) {
      await h.hub.notifyNow({ kind: 'progress', text });
    }
    await notify(h, { kind: 'question', text: 'Which branch?' });
    assert.equal(dms(h).filter(item => item.text.includes('batch')).length, 2);
    assert.match(dms(h).at(-1)?.text ?? '', /Which branch\?/);
  });

  it("links issues to the instance's address where a channel's own is empty", async () => {
    h = await createHarness({
      channels: [
        {
          id: 'own',
          platform: 'whatsapp',
          options: { issueBase: 'https://own.example/' },
        },
        { id: 'empty', platform: 'whatsapp', options: { issueBase: '' } },
      ],
    });
    const { hub, services } = h;
    await services.settings.update('instance', {
      issueBase: 'https://instance.example/',
    });
    await hub.reconcile();
    /** @param {string} id - The channel */
    const linked = id => {
      const runtime = hub.runtime(id);
      assert.ok(runtime);
      return hub.format(runtime, { kind: 'progress', text: 'Closed #7' });
    };
    assert.match(linked('own'), /https:\/\/own\.example\/7/);
    assert.match(linked('empty'), /https:\/\/instance\.example\/7/);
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
    const [announcement] = dms(h);
    assert.ok(announcement);
    assert.match(announcement.text, /^\u{1F510} \*Approval needed\*/u);
    assert.match(announcement.text, new RegExp(`yes ${approval.ref}`));
    assert.match(
      announcement.text,
      new RegExp(`_ref ${approval.ref} \\u00B7 \\d\\d:\\d\\d UTC_$`)
    );
    assert.deepEqual(
      dms(h)
        .map(note => note.to)
        .toSorted(),
      [PHONES.alice, PHONES.bob]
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
    const [announcement] = dms(h);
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
    h.platform().memory.failSends(2);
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
      dms(h).filter(item => item.text.includes('Approval needed')).length,
      0
    );
    const keys = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(keys, []);
  });

  it('leaves decisions taken elsewhere and expiries to the approvers inbox, not a chat reply', async () => {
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
    const announced = dms(h).length;
    assert.equal(announced, 4, 'both approvers are asked privately, per ref');
    const alice = await h.services.people.get('Alice');
    /** @returns {Promise<string[]>} Refs of approvals the inbox still asks about */
    const pending = async () => {
      const page = await notifications(
        harness.services,
        {
          projectIds: null,
          owner: alice.id,
          admin: true,
          recipientId: alice.id,
        },
        harness.clock.now(),
        { limit: 100, cursor: 0 }
      );
      return page.items
        .map(item => item.ref ?? '')
        .filter(ref => ref === first.ref || ref === second.ref);
    };
    const asked = await pending();
    assert.deepEqual(asked.toSorted(), [first.ref, second.ref].toSorted());
    await h.services.approvals.decide(first.ref, {
      approve: true,
      by: 'Alice',
      via: 'web',
      roles: ['owner'],
    });
    h.clock.advance(3_600_000);
    await h.services.approvals.expireDue();
    await h.settle();
    const lapsed = await h.services.approvals.get(second.ref);
    assert.equal(lapsed.state, 'expired');
    assert.deepEqual(groups(h), [], 'no group sees an outcome');
    assert.equal(dms(h).length, announced, 'no outcome message follows');
    const kept = await h.services.kv.keys(APPROVAL_MESSAGES_NAMESPACE);
    assert.deepEqual(kept, [], 'no group message is kept for an outcome');
    const left = await pending();
    assert.deepEqual(left, [], 'the settled approvals leave the inbox instead');
  });

  it('answers a decision taken in chat where it was taken and informs no other channel', async () => {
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
    const before = h.sent('wa2').length;
    await h.receive({ from: PHONES.alice, text: `yes ${approval.ref}` });
    await h.settle();
    const decided = await h.services.approvals.get(approval.ref);
    assert.equal(decided.state, 'approved');
    assert.ok(
      h
        .sent('wa')
        .some(item => item.type === 'react' && item.emoji === '\u{1F44D}'),
      'the channel that took the decision acknowledges it'
    );
    for (const id of ['wa', 'wa2']) {
      assert.ok(
        !h
          .sent(id)
          .some(item => /was approved/.test('text' in item ? item.text : '')),
        `${id} gets no outcome message`
      );
      assert.deepEqual(groups(harness, id), []);
    }
    assert.equal(
      h.sent('wa2').length,
      before,
      'the other channel hears nothing'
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

  it('keeps replies across a restart and a long terms review', async () => {
    h = await createHarness();
    const { services, hub, clock } = h;
    await h.receive({ from: PHONES.bob, text: 'ping', mentionsBot: true });
    const [request] = await services.requests.listOpen();
    await hub.stop();
    await services.kv.set('integration.terms', 'whatsapp:wa', {
      version: 'previous',
    });
    await services.requests.reply(request.id, 'held reply', {
      by: 'orchestrator',
    });
    await hub.start();
    await waitUntil(
      () => hub.runtime('wa')?.status.detail === 'Waiting for terms review'
    );
    clock.advance(3 * 86400000);
    await hub.sweepReplies();
    const held = await services.requests.undeliveredReplies();
    assert.equal(held.length, 1);
    await services.terms.record(
      {
        person: 'Owner',
        personId: null,
        kind: 'whatsapp',
        via: 'socket',
        challengeId: 'test',
        termsAccepted: true,
        version: TERMS.whatsapp.version,
      },
      'wa'
    );
    await waitUntil(
      () => hub.runtime('wa')?.platform?.status().status === 'connected'
    );
    await hub.sweepReplies();
    await hub.sweepReplies();
    assert.equal(
      groups(h).filter(item => item.text.includes('held reply')).length,
      1
    );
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

/**
 * Runs the supervisor, then waits for the start it may have begun.
 * @param {Harness['hub']} hub
 */
const supervised = async hub => {
  await hub.supervise();
  await hub.runtime('wa')?.start.over;
};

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
    await supervised(h.hub);
    assert.equal(h.platform(), first, 'not before the backoff');
    h.clock.advance(31_000);
    await supervised(h.hub);
    assert.notEqual(h.platform(), first);
    assert.equal(h.hub.describe('wa').status, 'connected');
  });

  it('leaves a channel an admin disconnected alone', async () => {
    h = await createHarness();
    await h.hub.disconnect('wa');
    const stopped = h.platform();
    h.clock.advance(3_600_000);
    await supervised(h.hub);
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
      detail: { reason: marker, extra: 'privateField' },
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

for (const change of [
  'none',
  'revoke project',
  'unlink',
  'opt out',
  'disable channel',
  'lose leadership',
  'revoke after preference read',
  'unlink after preference read',
  'opt out after preference read',
]) {
  it(`revalidates a prepared Telegram digest before sending: ${change}`, async () => {
    h = await createHarness({
      channels: [
        {
          id: 'tg',
          platform: 'telegram',
          secrets: { botToken: '123:abc' },
        },
      ],
    });
    const { services, clock, hub } = h;
    const person = await services.people.get('Bob');
    const { code } = await services.people.createLinkCode(person.id);
    await h.receive(
      { from: '456', chatKind: 'dm', chatId: '456', text: `/link ${code}` },
      'tg'
    );
    h.sent('tg').length = 0;
    const project = await createProject(services, 'private');
    const actor = { by: 'test' };
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Private build', prompt: 'work' },
      actor
    );
    await services.queue.park(job.id, actor);
    const owner = `person:${person.id}`;
    const prefs = {
      action: 'delivery',
      kinds: ['job'],
      channels: ['telegram'],
      start: 0,
      end: 0,
    };
    await services.kv.set('notification-delivery', owner, prefs);
    const notices = services.jobs.notices;
    const settingsGet = services.settings.get;
    const kvGet = services.kv.get;
    const outsideDelivery = AsyncLocalStorage.snapshot();
    const atSend = change.endsWith('after preference read');
    /** @type {Promise<void> | undefined} */
    let updated;
    let committed = false;
    /** @type {boolean[]} */
    const commitsAtSend = [];
    const platform = h.platform('tg');
    const send = platform.sendDm.bind(platform);
    platform.sendDm = message =>
      send({
        ...message,
        dispatch: start =>
          message.dispatch
            ? message.dispatch(() => {
                commitsAtSend.push(committed);
                return start();
              })
            : start(),
      });
    let prepared = false;
    services.jobs.notices = async (...args) => {
      const rows = await notices(...args);
      prepared ||= rows.some(row => row.id === job.id);
      if (change === 'lose leadership' && prepared) {
        h?.setLeader(false);
      }
      return rows;
    };
    services.settings.get = async (...args) => {
      const value = await settingsGet(...args);
      if (args[0] === 'messaging' && prepared && !atSend) {
        prepared = false;
        if (change === 'revoke project') {
          await services.people.update(person.id, {
            permissions: { actions: ['ask'], projects: [] },
          });
        } else if (change === 'unlink') {
          await services.people.unlink(person.id, 'telegram', '456');
        } else if (change === 'opt out') {
          await services.kv.set('notification-delivery', owner, {
            ...prefs,
            channels: [],
          });
        } else if (change === 'disable channel') {
          const settings = await settingsGet('messaging');
          await services.settings.update('messaging', {
            channels: settings.channels.map(bot => ({
              ...bot,
              enabled: false,
            })),
          });
          return settingsGet(...args);
        } else if (change === 'lose leadership') {
          h?.setLeader(false);
        }
      }
      return value;
    };
    const { store } = h;
    services.kv.get = async (...args) => {
      const value = await kvGet(...args);
      if (
        atSend &&
        prepared &&
        !updated &&
        args[0] === 'notification-delivery' &&
        args[1] === owner
      ) {
        updated = outsideDelivery(async () => {
          if (change.startsWith('revoke')) {
            await services.people.update(person.id, {
              permissions: { actions: ['ask'], projects: [] },
            });
          } else if (change.startsWith('unlink')) {
            await services.people.unlink(person.id, 'telegram', '456');
          } else {
            await services.kv.set('notification-delivery', owner, {
              ...prefs,
              channels: [],
            });
          }
          committed = true;
        });
        if (!store.inTx()) {
          await updated;
        }
      }
      return value;
    };
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
    await updated;
    assert.ok(
      !commitsAtSend.includes(true),
      'delivery started after access changed'
    );
    const sent = await services.kv.get(
      'notification-sent',
      `${owner}:telegram`
    );
    if (atSend) {
      assert.equal(committed, true);
    }
    if (change === 'none' || (atSend && commitsAtSend.length)) {
      assert.equal(dms(h, 'tg').length, 1);
      assert.match(dms(h, 'tg')[0].text, /Private build/);
      assert.equal(sent?.length, 1);
    } else {
      assert.deepEqual(dms(h, 'tg'), []);
      assert.equal(sent, undefined);
    }
  });
}

/**
 * Runs the real adapters over fake clients with controllable transport delays.
 * @param {'Discord user lookup' | 'Discord DM lookup' | 'Discord HTTP retry' | 'Telegram HTML rejection'} boundary - Where to pause
 * @param {() => Promise<void>} pause - Point at which access changes
 * @param {string[]} sent - Delivered content
 */
const pausedAdapter = (boundary, pause, sent) => {
  const discord = boundary !== 'Telegram HTML rejection';
  let requests = 0;
  /**
   * @param {string} url - The fake request URL
   * @param {{body?: unknown}} init - The serialized message payload
   */
  const makeRequest = async (url, init) => {
    requests += 1;
    if (boundary === 'Discord HTTP retry' && requests === 1) {
      await pause();
      return new Response(null, { status: 503 });
    }
    const payload = JSON.parse(String(init.body));
    sent.push(payload.content);
    return Response.json({ id: '1' });
  };
  class Client extends EventEmitter {
    rest = { request: async () => {} };
    /** @param {import('discord.js').ClientOptions} options - REST transport */
    constructor(options) {
      super();
      this.request = options.rest?.makeRequest ?? makeRequest;
    }
    /** @param {{content: string}} payload - Discord message */
    send = async payload => {
      const url = 'https://discord.test/messages';
      const options = { method: 'POST', body: JSON.stringify(payload) };
      const response = await this.request(url, options);
      if (response.status === 503) {
        const retried = await this.request(url, options);
        return retried.json();
      }
      return response.json();
    };
    createDM = async () => {
      if (boundary === 'Discord DM lookup') {
        await pause();
      }
      return { send: this.send };
    };
    users = {
      fetch: async () => {
        if (boundary === 'Discord user lookup') {
          await pause();
        }
        return {
          createDM: this.createDM,
          send: async (/** @type {{content: string}} */ payload) => {
            const target = await this.createDM();
            return target.send(payload);
          },
        };
      },
    };
    login = async () => this.emit(Events.ClientReady, {});
    destroy = async () => {};
  }
  class Bot {
    botInfo = { id: 1 };
    api = {
      config: { use() {} },
      /** @param {string} chatId - Destination
       * @param {string} text - Telegram message
       * @param {{parse_mode?: string}} options - Message formatting */
      sendMessage: async (chatId, text, options) => {
        if (options.parse_mode === 'HTML') {
          await pause();
          throw Object.assign(new Error("can't parse entities"), {
            error_code: 400,
          });
        }
        sent.push(text);
        return { message_id: 1 };
      },
    };
    catch = () => {};
    use = () => {};
    init = async () => {};
    /** @param {{onStart: () => void}} options - Startup callback */
    start = async options => options.onStart();
    isRunning = () => false;
  }
  const opts = platformOptions(
    { platform: discord ? 'discord' : 'telegram' },
    {
      lib: discord
        ? {
            Client,
            Events,
            GatewayIntentBits,
            Partials,
            DefaultRestOptions: { makeRequest },
          }
        : { Bot },
    }
  );
  return discord ? discordPlatform(opts) : telegramPlatform(opts);
};

for (const interruption of ['shutdown', 'leadership loss']) {
  it(`retries an interrupted outbox delivery after ${interruption}`, async () => {
    h = await createHarness({
      messaging: { web: { enabled: false } },
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        { id: 'dc', platform: 'discord', secrets: { botToken: 'test' } },
      ],
    });
    const { services, clock, hub, setLeader } = h;
    const early = h.sent();
    const alice = await services.people.get('Alice');
    const carol = await services.people.update('Carol', {
      identities: { discord: ['456'] },
    });
    await enqueueNotification(
      services,
      { kind: 'alert', text: 'Build failed', to: ['Alice', 'Carol'], dm: true },
      { now: clock.now() }
    );
    const [key] = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.ok(key);

    /** @type {string[]} */
    const sent = [];
    /** @type {Promise<void> | undefined} */
    let stopping;
    const adapter = pausedAdapter(
      'Discord DM lookup',
      async () => {
        if (interruption === 'shutdown') {
          stopping = hub.stop();
        } else {
          setLeader(false);
        }
      },
      sent
    );
    const runtime = hub.runtime('dc');
    assert.ok(runtime?.platform);
    const memory = runtime.platform;
    await adapter.start();
    runtime.platform = adapter;
    await hub.drainOutbox();
    await stopping;
    if (interruption === 'leadership loss') {
      runtime.platform = memory;
      await adapter.stop();
    }

    assert.deepEqual(sent, []);
    assert.equal(early.filter(m => m.type === 'dm').length, 1);
    const pending = await services.kv.get(OUTBOX_NAMESPACE, key);
    assert.ok(pending, 'interrupted delivery is still queued');
    assert.deepEqual(pending.done, [`dm:${alice.id}`]);
    clock.advance(61_000);
    if (interruption === 'shutdown') {
      await hub.start();
    } else {
      setLeader(true);
    }
    await hub.drainOutbox();
    const ownerDeliveries = new Set([...early, ...h.sent()]);
    assert.equal([...ownerDeliveries].filter(m => m.type === 'dm').length, 1);
    assert.deepEqual(
      dms(h, 'dc').map(m => m.to),
      [carol.identities.discord?.[0]]
    );
    const remaining = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(remaining, []);
  });
}

for (const boundary of /** @type {const} */ ([
  'Discord user lookup',
  'Discord DM lookup',
  'Discord HTTP retry',
  'Telegram HTML rejection',
])) {
  const channel = boundary.startsWith('Discord') ? 'discord' : 'telegram';
  for (const change of ['none', 'revoke project', 'unlink', 'opt out']) {
    it(`authorizes digest dispatch after ${boundary}: ${change}`, async () => {
      h = await createHarness({
        channels: [
          { id: 'digest', platform: channel, secrets: { botToken: '123:abc' } },
        ],
      });
      const { services, clock, hub } = h;
      const person = await services.people.get('Bob');
      const { code } = await services.people.createLinkCode(person.id);
      await h.receive(
        { from: '456', chatKind: 'dm', chatId: '456', text: `/link ${code}` },
        'digest'
      );
      const project = await createProject(services, 'private');
      const actor = { by: 'test' };
      const job = await services.queue.enqueue(
        { project: project.id, title: 'Private build', prompt: 'work' },
        actor
      );
      await services.queue.park(job.id, actor);
      const owner = `person:${person.id}`;
      const prefs = {
        action: 'delivery',
        kinds: ['job'],
        channels: [channel],
        start: 0,
        end: 0,
      };
      await services.kv.set('notification-delivery', owner, prefs);
      const runtime = hub.runtime('digest');
      assert.ok(runtime?.platform);
      const memory = runtime.platform;
      /** @type {string[]} */
      const sent = [];
      let paused = false;
      const adapter = pausedAdapter(
        boundary,
        async () => {
          paused = true;
          if (change === 'revoke project') {
            await services.people.update(person.id, {
              permissions: { actions: ['ask', 'request'], projects: [] },
            });
          } else if (change === 'unlink') {
            await services.people.unlink(person.id, channel, '456');
          } else if (change === 'opt out') {
            await services.kv.set('notification-delivery', owner, {
              ...prefs,
              channels: [],
            });
          }
        },
        sent
      );
      await adapter.start();
      runtime.platform = adapter;
      try {
        await deliverInbox({
          services,
          clock,
          hub,
          log: createLogger({ level: 'silent' }),
        });
      } finally {
        runtime.platform = memory;
        await adapter.stop();
      }
      assert.equal(paused, true);
      const delivered = await services.kv.get(
        'notification-sent',
        `${owner}:${channel}`
      );
      if (change === 'none') {
        assert.equal(sent.length, 1);
        assert.match(sent[0], /Private build/);
        assert.equal(delivered?.length, 1);
      } else {
        assert.deepEqual(sent, []);
        assert.equal(delivered, undefined);
      }
    });
  }
}

/**
 * Runs Bolt's HTTP client with a fake receiver and one retried content request.
 * @param {import('node:test').TestContext} test - The current test
 * @param {() => Promise<void>} pause - Point at which access changes
 * @param {string[]} sent - Delivered content
 * @param {object} [config] - HTTP retry and transport overrides
 * @param {number} [config.retries] - HTTP retries the SDK can attempt
 * @param {string | null} [config.group] - Group configured on the adapter
 * @param {(path: string, signal?: AbortSignal | null) => Promise<Response | undefined>} [config.respond] - Overrides a Slack response
 */
const pausedSlack = (
  test,
  pause,
  sent,
  { retries = 1, group = null, respond } = {}
) => {
  class SocketModeReceiver {
    client = new EventEmitter();
    init() {}
    async start() {}
    async stop() {}
  }
  class RetryingApp extends App {
    /** @param {ConstructorParameters<typeof App>[0]} options - App configuration */
    constructor(options = {}) {
      super({
        ...options,
        tokenVerificationEnabled: false,
        clientOptions: {
          ...options.clientOptions,
          retryConfig: { retries, minTimeout: 0 },
        },
      });
    }
  }
  let requests = 0;
  test.mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      const path = new URL(url).pathname;
      const response = await respond?.(path, init.signal);
      if (response) {
        return response;
      }
      switch (path) {
        case '/api/auth.test':
          return Response.json({ ok: true, user_id: 'UBOT' });
        case '/api/conversations.open':
          return Response.json({ ok: true, channel: { id: 'D456' } });
        case '/api/chat.postMessage': {
          requests += 1;
          if (requests === 1) {
            await pause();
            return new Response(null, { status: 503 });
          }
          sent.push(new URLSearchParams(String(init.body)).get('text') ?? '');
          return Response.json({ ok: true, channel: 'D456', ts: '1' });
        }
        default:
          throw new Error(`Unexpected Slack request: ${url}`);
      }
    }
  );
  return slackPlatform(
    platformOptions(
      { platform: 'slack', group },
      {
        secrets: { botToken: 'xoxb-fake', appToken: 'xapp-fake' },
        lib: { App: RetryingApp, SocketModeReceiver },
      }
    )
  );
};

it('retains a rate-limited Slack group reply when the hub stops', async test => {
  h = await createHarness({
    channels: [
      {
        id: 'slack',
        platform: 'slack',
        group: 'C456',
        secrets: { botToken: 'test', appToken: 'xapp-fake' },
      },
    ],
  });
  const { hub, services } = h;
  const person = await services.people.update('Bob', {
    identities: { slack: ['456'] },
  });
  await h.receive({ from: '456', text: 'ping', mentionsBot: true }, 'slack');
  const [request] = await services.requests.listOpen();
  assert.equal(request?.personId, person.id);
  const requested = Promise.withResolvers();
  let attempts = 0;
  const adapter = pausedSlack(test, async () => {}, [], {
    group: 'C456',
    async respond(path) {
      if (path === '/api/chat.postMessage') {
        attempts += 1;
        if (attempts === 1) {
          requested.resolve(undefined);
          return new Response(null, {
            status: 429,
            headers: { 'Retry-After': '2' },
          });
        }
        return Response.json({ ok: true, channel: 'C456', ts: '1' });
      }
    },
  });
  const runtime = hub.runtime('slack');
  assert.ok(runtime?.platform);
  await adapter.start();
  runtime.platform = adapter;
  await services.requests.reply(request.id, 'pong', { by: 'orchestrator' });
  const sweeping = hub.sweepReplies();
  await requested.promise;
  await setImmediate();
  await hub.stop();
  try {
    const result = await Promise.race([
      sweeping.then(() => 'settled'),
      setTimeout(1000, 'waiting', { ref: false }),
    ]);
    assert.equal(result, 'settled');
    assert.equal(attempts, 1);
    const pending = await services.requests.undeliveredReplies();
    assert.equal(pending[0]?.requestId, request.id);
  } finally {
    await sweeping;
  }
  await hub.start();
  await waitUntil(
    () => hub.runtime('slack')?.platform?.status().status === 'connected'
  );
  await hub.sweepReplies();
  assert.equal(
    groups(h, 'slack').filter(item => item.text.includes('pong')).length,
    1
  );
  assert.equal(attempts, 1);
});

for (const [platform, path] of /** @type {const} */ ([
  ['discord', '/users/1300000000000000001'],
  ['discord', '/users/@me/channels'],
  ['discord', '/channels/1100000000000000001/messages'],
  ['telegram', '/bot123:abc/sendMessage'],
])) {
  it(
    `persists outbox progress on shutdown during ${platform} ${path}`,
    { timeout: 5000 },
    async test => {
      const to = platform === 'discord' ? '1300000000000000001' : '456';
      const channelId = '1100000000000000001';
      const telegramAccount = {
        id: 1,
        is_bot: true,
        username: 'test',
        first_name: 'Test',
      };
      const requested = Promise.withResolvers();
      let attempts = 0;
      /**
       * Simulates the HTTP server with a finite stall so a regression can settle.
       * @param {string | URL} url - HTTP endpoint
       * @param {{signal?: AbortSignal | null}} [init] - HTTP options
       */
      const respond = async (url, init) => {
        const endpoint = new URL(url).pathname.replace(/^\/api\/v10/, '');
        if (endpoint === path && ++attempts === 1) {
          requested.resolve(init?.signal);
          if (platform === 'discord') {
            return Response.json(
              { retry_after: 2 },
              {
                status: 429,
                headers: { 'Retry-After': '2' },
              }
            );
          }
          await setTimeout(2000, undefined, {
            signal: init?.signal ?? undefined,
          });
        }
        if (endpoint === '/users/@me/channels') {
          return Response.json({
            id: channelId,
            type: Discord.ChannelType.DM,
            recipients: [{ id: to, username: 'carol' }],
          });
        }
        if (endpoint.endsWith('/messages')) {
          return Response.json({
            id: '1',
            channel_id: channelId,
            author: { id: '1', username: 'bot' },
          });
        }
        if (endpoint === '/bot123:abc/getMe') {
          return Response.json({ ok: true, result: telegramAccount });
        }
        if (endpoint === '/bot123:abc/sendMessage') {
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        assert.equal(endpoint, `/users/${to}`);
        return Response.json({ id: to, username: 'carol' });
      };
      class Client extends Discord.Client {
        async login() {
          this.rest.setToken('test');
          this.user = /** @type {Discord.ClientUser} */ ({
            id: '1200000000000000001',
            username: 'bot',
          });
          this.emit(
            Events.ClientReady,
            /** @type {Discord.Client<true>} */ (this)
          );
          return 'test';
        }
      }
      class TelegramBot extends GrammyBot {
        constructor() {
          super('123:abc', { client: { fetch: respond } });
        }
        /** @param {import('grammy').PollingOptions} [options] - Polling options */
        async start(options) {
          await options?.onStart?.(this.botInfo);
        }
      }
      h = await createHarness({
        messaging: { web: { enabled: false } },
        channels: [
          { id: 'wa', platform: 'whatsapp', group: GROUP },
          { id: 'bot', platform, secrets: { botToken: '123:abc' } },
        ],
      });
      const { services, clock, hub } = h;
      const delivered = h.sent();
      const alice = await services.people.get('Alice');
      await services.people.update('Carol', {
        identities: { [platform]: [to] },
      });
      await enqueueNotification(
        services,
        {
          kind: 'alert',
          text: 'Build failed',
          to: ['Alice', 'Carol'],
          dm: true,
        },
        { now: clock.now() }
      );
      const [key] = await services.kv.keys(OUTBOX_NAMESPACE);
      assert.ok(key);
      const adapter =
        platform === 'discord'
          ? discordPlatform(
              platformOptions(
                { platform },
                {
                  lib: {
                    ...Discord,
                    Client,
                    DefaultRestOptions: {
                      ...Discord.DefaultRestOptions,
                      makeRequest: respond,
                    },
                  },
                }
              )
            )
          : telegramPlatform(
              platformOptions({ platform }, { lib: { Bot: TelegramBot } })
            );
      const runtime = hub.runtime('bot');
      assert.ok(runtime?.platform);
      await adapter.start();
      runtime.platform = adapter;
      if (platform === 'telegram') {
        const timeout = AbortSignal.timeout;
        test.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => {
          assert.ok(ms < 30_000);
          return timeout(100);
        });
      }
      const draining = hub.drainOutbox();
      const signal = await Promise.race([
        requested.promise,
        draining.then(() => assert.fail(`Missing HTTP request for ${path}`)),
      ]);
      await setImmediate();
      const stopped = hub.stop();
      try {
        const result = await Promise.race([
          stopped.then(() => 'stopped'),
          setTimeout(1000, 'waiting', { ref: false }),
        ]);
        assert.equal(result, 'stopped');
        if (platform === 'telegram') {
          assert.equal(signal?.aborted, true);
        }
        const pending = await services.kv.get(OUTBOX_NAMESPACE, key);
        assert.deepEqual(pending?.done, [`dm:${alice.id}`]);
        assert.equal(attempts, 1);
      } finally {
        await stopped;
        await draining;
      }
      clock.advance(61_000);
      await hub.start();
      await hub.drainOutbox();
      assert.equal(delivered.filter(item => item.type === 'dm').length, 1);
      assert.deepEqual(dms(h), []);
      assert.deepEqual(
        dms(h, 'bot').map(item => item.to),
        [to]
      );
      const remaining = await services.kv.keys(OUTBOX_NAMESPACE);
      assert.deepEqual(remaining, []);
    }
  );
}

for (const [phase, path, status, lane] of /** @type {const} */ ([
  ['pending DM lookup', '/api/conversations.open', null, 'outbox'],
  ['rate-limited DM lookup', '/api/conversations.open', 429, 'outbox'],
  ['rate-limited DM post', '/api/chat.postMessage', 429, 'outbox'],
  ['rate-limited DM lookup', '/api/conversations.open', 429, 'progress'],
])) {
  it(`stops during a Slack ${phase} in the ${lane} lane`, async test => {
    h = await createHarness({
      messaging: { web: { enabled: false } },
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        {
          id: 'slack',
          platform: 'slack',
          secrets: { botToken: 'test', appToken: 'xapp-fake' },
        },
      ],
    });
    const { services, clock, hub } = h;
    const early = h.sent();
    const alice = await services.people.get('Alice');
    const carol = await services.people.update('Carol', {
      identities: { slack: ['456'] },
    });
    if (lane === 'progress') {
      await services.people.update('Alice', {
        identities: { whatsapp: [], slack: ['123'] },
      });
      await services.eventsLog.append('job.succeeded', {
        data: { jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2', title: 'Build' },
      });
      await hub.progress.idle();
    } else {
      await enqueueNotification(
        services,
        {
          kind: 'alert',
          text: 'Build failed',
          to: ['Alice', 'Carol'],
          dm: true,
        },
        { now: clock.now() }
      );
    }
    /** @type {string[]} */
    const sent = [];
    const requested = Promise.withResolvers();
    let attempts = 0;
    const adapter = pausedSlack(test, async () => {}, sent, {
      async respond(url, signal) {
        if (url !== path || attempts++ !== 0) {
          return;
        }
        requested.resolve(signal);
        if (status === null) {
          await setTimeout(2000, undefined, { signal: signal ?? undefined });
          return;
        }
        return new Response(null, { status, headers: { 'Retry-After': '2' } });
      },
    });
    const runtime = hub.runtime('slack');
    assert.ok(runtime?.platform);
    await adapter.start();
    runtime.platform = adapter;
    const draining =
      lane === 'progress' ? hub.progress.flush() : hub.drainOutbox();
    const signal = await requested.promise;
    await setImmediate();
    const stopped = hub.stop();
    try {
      const result = await Promise.race([
        stopped.then(() => 'stopped'),
        setTimeout(1000, 'waiting', { ref: false }),
      ]);
      assert.equal(result, 'stopped');
      if (status === null) {
        assert.equal(signal?.aborted, true);
      }
      assert.deepEqual(sent, []);
      assert.equal(attempts, 1);
    } finally {
      await stopped;
      await draining;
    }
    if (lane === 'progress') {
      return;
    }
    const [key] = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.ok(key);
    const pending = await services.kv.get(OUTBOX_NAMESPACE, key);
    assert.deepEqual(pending?.done, [`dm:${alice.id}`]);
    clock.advance(61_000);
    await hub.start();
    await hub.drainOutbox();
    assert.equal(early.filter(m => m.type === 'dm').length, 1);
    assert.deepEqual(dms(h), []);
    assert.deepEqual(
      dms(h, 'slack').map(m => m.to),
      [carol.identities.slack?.[0]]
    );
    const remaining = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(remaining, []);
  });
}

it('ends Slack HTTP retries when private delivery is interrupted', async test => {
  /** @type {string[]} */
  const sent = [];
  const adapter = pausedSlack(test, async () => {}, sent, { retries: 2 });
  test.after(() => adapter.stop());
  await adapter.start();
  let dispatches = 0;
  await assert.rejects(
    adapter.sendDm({
      to: '456',
      text: 'Private alert',
      async dispatch(start) {
        dispatches += 1;
        if (dispatches > 1) {
          throw unavailable('Messaging delivery is interrupted');
        }
        return start();
      },
    }),
    { code: 'E_UNAVAILABLE' }
  );
  assert.equal(dispatches, 2);
  assert.deepEqual(sent, []);
});

for (const [platform, boundary, change] of /** @type {const} */ ([
  ['discord', 'Discord DM lookup', 'none'],
  ['discord', 'Discord user lookup', 'revoke project'],
  ['discord', 'Discord DM lookup', 'revoke project'],
  ['discord', 'Discord DM lookup', 'relink'],
  ['discord', 'Discord DM lookup', 'disable DMs'],
  ['discord', 'Discord HTTP retry', 'revoke project'],
  ['telegram', 'Telegram HTML rejection', 'revoke project'],
  ['slack', 'Slack HTTP retry', 'none'],
  ['slack', 'Slack HTTP retry', 'revoke project'],
])) {
  it(`authorizes outbox dispatch after ${boundary}: ${change}`, async test => {
    h = await createHarness({
      channels: [
        {
          id: 'chat',
          platform,
          secrets: { botToken: '123:abc', appToken: 'xapp-fake' },
        },
      ],
    });
    const { services, hub } = h;
    const project = await createProject(services, 'private');
    const person = await services.people.update('Carol', {
      permissions: { actions: ['ask', 'request'], projects: [project.id] },
      identities: { [platform]: ['456'] },
    });
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Private build', prompt: 'work' },
      { by: 'test' }
    );
    await services.eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: { level: 'error', kind: 'ci.failed', text: 'Private CI failure' },
    });
    await hub.progress.idle();
    const queued = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(queued.length, 1);

    /** @type {string[]} */
    const sent = [];
    let paused = false;
    const pause = async () => {
      paused = true;
      if (change === 'revoke project') {
        await services.people.update(person.id, {
          permissions: { actions: ['ask', 'request'], projects: [] },
        });
      } else if (change === 'relink') {
        await services.people.unlink(person.id, platform, '456');
        await services.people.link(person.id, platform, '789');
      } else if (change === 'disable DMs') {
        const settings = await services.settings.get('messaging');
        await services.settings.update('messaging', {
          channels: settings.channels.map(bot => ({ ...bot, dm: false })),
        });
      }
    };
    const adapter =
      boundary === 'Slack HTTP retry'
        ? pausedSlack(test, pause, sent)
        : pausedAdapter(boundary, pause, sent);
    const runtime = hub.runtime('chat');
    assert.ok(runtime?.platform);
    const memory = runtime.platform;
    await adapter.start();
    runtime.platform = adapter;
    try {
      await hub.drainOutbox();
    } finally {
      runtime.platform = memory;
      await adapter.stop();
    }
    assert.equal(paused, true);
    if (change === 'none') {
      assert.equal(sent.length, 1);
      assert.match(sent[0], /Private CI failure/);
    } else {
      assert.deepEqual(sent, []);
    }
    const pending = await services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(pending, []);
  });
}

it('bounds large digest batches and continues after one recipient fails', async t => {
  h = await createHarness({
    people: false,
    messaging: { web: { enabled: true } },
  });
  const { services, clock, hub } = h;
  const first = await services.people.create({
    name: 'First',
    roles: ['owner'],
  });
  const second = await services.people.create({
    name: 'Second',
    roles: ['owner'],
  });
  await services.eventsLog.append('alert', {
    data: {
      level: 'warning',
      kind: 'orchestrator.usage_limited',
      text: `Large usage notice ${'x'.repeat(6500)}`,
    },
  });
  await services.requests.post({
    fromLabel: 'tester',
    source: 'cli',
    text: 'Can I have the API key?',
  });
  for (const [person, kind] of /** @type {const} */ ([
    [first, 'usage'],
    [second, 'request'],
  ])) {
    await services.kv.set('notification-delivery', `person:${person.id}`, {
      action: 'delivery',
      kinds: [kind],
      channels: ['web'],
      start: 0,
      end: 0,
    });
  }
  const runtime = hub.runtimes().find(r => String(r.config.platform) === 'web');
  assert.ok(runtime?.platform);
  const original = services.kv.set;
  let failed = false;
  /** @type {typeof original} */
  const failOnce = (namespace, key, value, options) => {
    if (
      namespace === 'notification-sent' &&
      key === `person:${first.id}:web` &&
      !failed
    ) {
      failed = true;
      throw new Error('test digest marker write failure');
    }
    return original(namespace, key, value, options);
  };
  t.mock.method(services.kv, 'set', failOnce);
  const observed = t.mock.method(runtime.platform, 'sendDm');
  await deliverInbox({
    services,
    clock,
    hub,
    log: createLogger({ level: 'silent' }),
  });
  assert.equal(failed, true);
  assert.equal(observed.mock.callCount(), 2);
  assert.ok(
    observed.mock.calls.every(
      ({ arguments: [message] }) => message.text.length <= 6000
    )
  );
  const later = await services.webChat.list(second.id);
  assert.equal(later.length, 1);
  assert.match(later[0].text, /Can I have the API key\?/);
});

/** @param {boolean} dm - The channel can send DMs */
const groupAcknowledgment = dm =>
  dm ? 'This answer is private.' : 'Open a private chat for this answer.';

/** @param {boolean} group - Whether the reply starts in the group */
const replyOrigin = group =>
  group
    ? { from: '456', chatKind: /** @type {const} */ ('group'), chatId: '789' }
    : { from: '456', chatKind: /** @type {const} */ ('dm'), chatId: '456' };

/** @param {string} scenario - Change to apply between transport attempts */
const replyBoundary = scenario =>
  scenario === 'deferred project revoked'
    ? 'Discord HTTP retry'
    : 'Discord DM lookup';

it('authorizes private command and deferred replies at the actual submission', async t => {
  for (const scenario of [
    'project revoked',
    'permission revoked',
    'identity unlinked',
    'system approval access narrowed',
    'deferred project revoked',
    'deferred project allowed',
    'group approval project revoked',
    'group approval allowed',
    'group approval without DMs',
    'allowed',
  ]) {
    await t.test(scenario, async () => {
      const relay =
        scenario.startsWith('deferred') ||
        scenario === 'permission revoked' ||
        scenario === 'identity unlinked';
      const scopedRelay = scenario.startsWith('deferred');
      const groupApproval = scenario.startsWith('group approval');
      const systemApproval = scenario === 'system approval access narrowed';
      const dm = scenario !== 'group approval without DMs';
      const allowed = scenario.endsWith('allowed');
      const harness = await createHarness({
        messaging: { approvals: { inDm: true, reactions: false } },
        channels: [
          {
            id: 'dc',
            platform: 'discord',
            group: '789',
            dm,
            secrets: { botToken: '123:abc' },
          },
        ],
      });
      await using fixture = new AsyncDisposableStack();
      fixture.defer(() => harness.stop());
      const { services, hub } = harness;
      const bob = await services.people.get('Bob');
      const project = await createProject(services, 'private');
      await services.people.update(bob.id, {
        identities: { discord: ['456'] },
        permissions: {
          actions: ['ask', 'request', 'approve'],
          projects: systemApproval ? null : [project.id],
        },
      });
      const inbound = replyOrigin(groupApproval);
      const job = await services.queue.enqueue(
        { project: project.id, title: 'Private build', prompt: 'work' },
        { by: 'test' }
      );
      if (relay) {
        await harness.receive({ ...inbound, text: 'Please answer here' }, 'dc');
      }
      /** @type {string[]} */
      const sent = [];
      let paused = false;
      const adapter = pausedAdapter(
        replyBoundary(scenario),
        async () => {
          paused = true;
          if (scenario === 'identity unlinked') {
            await services.people.unlink(bob.id, 'discord', '456');
          } else if (systemApproval) {
            await services.people.update(bob.id, {
              permissions: {
                actions: ['ask', 'approve'],
                projects: [project.id],
              },
            });
          } else if (!allowed) {
            await services.people.update(bob.id, {
              permissions: {
                actions:
                  scenario === 'permission revoked'
                    ? []
                    : ['ask', 'request', 'approve'],
                projects: [],
              },
            });
          }
        },
        sent
      );
      await adapter.start();
      fixture.defer(() => adapter.stop());
      const runtime = hub.runtime('dc');
      assert.ok(runtime?.platform);
      const memory = runtime.platform;
      const originalSend = memory.sendDm;
      memory.sendDm = adapter.sendDm.bind(adapter);
      try {
        if (relay) {
          const [request] = await services.requests.list({ personId: bob.id });
          assert.ok(request);
          await services.requests.reply(request.id, 'Private answer', {
            by: 'tester',
            projectId: scopedRelay ? project.id : undefined,
          });
          await hub.sweepReplies();
        } else if (systemApproval || groupApproval) {
          const approval = await services.approvals.create({
            kind: 'command',
            summary: 'Private operation',
            jobId: groupApproval ? job.id : undefined,
            requestedBy: 'tester',
          });
          await harness.receive(
            { ...inbound, text: `/approve ${approval.ref}` },
            'dc'
          );
          if (groupApproval) {
            const stored = await services.approvals.get(approval.id);
            assert.equal(stored.state, 'approved');
            assert.deepEqual(
              groups(harness, 'dc').map(item => item.text),
              [groupAcknowledgment(dm)]
            );
          }
        } else {
          await harness.receive({ ...inbound, text: `/job ${job.id}` }, 'dc');
        }
      } finally {
        memory.sendDm = originalSend;
      }
      assert.equal(paused, dm);
      assert.equal(sent.length, allowed ? 1 : 0);
    });
  }
});
