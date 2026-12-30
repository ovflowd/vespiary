import assert from 'node:assert/strict';
import { createECDH, hash } from 'node:crypto';
import { describe, it } from 'node:test';

import { testSession } from '#api/auth/__tests__/session-case.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { deliverySchema, notifications } from '#services/notifications.mjs';
import { createProject } from '#test/services.mjs';
import { countTurns, slowReads } from '#test/turns.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { deliverInbox } from '../notification-delivery.mjs';
import { enqueueInternal, enqueueNotification } from '../outbox.mjs';
import { deliverPush } from '../push/delivery.mjs';
import { cleanupHarness, dms, groups, notify } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Person } from '../../services/models.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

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

  for (const [label, rules, delivered] of /** @type {const} */ ([
    ['no warning rule', {}, true],
    ['instance warnings: never', { defaults: { warnings: 'never' } }, false],
    [
      'Web DM warnings: never over instance immediate',
      {
        defaults: { warnings: 'immediate' },
        channels: { web: { dm: { warnings: 'never' } } },
      },
      false,
    ],
    ['instance questions: never', { defaults: { questions: 'never' } }, true],
  ])) {
    it(`schedules terms with ${label}`, async () => {
      h = await createHarness({
        messaging: { web: { enabled: true }, notifications: rules },
      });
      const { services, clock, hub } = h;
      const { id } = await services.people.get('Alice');
      const account = await services.accounts.create({
        label: 'pending',
        provider: 'copilot',
        authKind: 'cli_login',
      });
      await services.accounts.ready('copilot', account.id);
      await services.kv.set('notification-delivery', `person:${id}`, {
        action: 'delivery',
        kinds: ['terms'],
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
      const messages = await services.webChat.list(id);
      assert.equal(messages.length, delivered ? 1 : 0);
      if (delivered) {
        assert.match(messages[0].text, /Review GitHub Copilot terms/);
      }
    });
  }

  for (const [kind, minutes, title] of /** @type {const} */ ([
    ['store', 60, 'Check store files'],
    ['terms', 30, 'Review GitHub Copilot terms'],
  ])) {
    it(`delivers a persistent ${kind} notice after ${minutes} minutes on Web`, async () => {
      h = await createHarness({
        messaging: {
          web: { enabled: true },
          ...(kind === 'terms' && {
            notifications: { defaults: { warnings: '30m' } },
          }),
        },
      });
      const { services, clock, hub } = h;
      if (kind === 'store') {
        services.health.files = async () => ({ unlocked: ['db'], deleted: [] });
      } else {
        const account = await services.accounts.create({
          label: 'pending',
          provider: 'copilot',
          authKind: 'cli_login',
        });
        await services.accounts.ready('copilot', account.id);
      }
      const { id } = await services.people.get('Alice');
      await services.kv.set('notification-delivery', `person:${id}`, {
        action: 'delivery',
        kinds: [kind],
        channels: ['web'],
        start: 0,
        end: 0,
      });
      const deps = {
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      };
      await deliverInbox(deps);
      const initial = await services.webChat.list(id);
      assert.equal(initial.length, 0);
      clock.advance((minutes - 1) * MINUTE_MS);
      await deliverInbox(deps);
      const early = await services.webChat.list(id);
      assert.equal(early.length, 0);
      clock.advance(2 * MINUTE_MS);
      await deliverInbox(deps);
      clock.advance(MINUTE_MS);
      await deliverInbox(deps);
      const messages = await services.webChat.list(id);
      assert.equal(messages.length, 1);
      assert.ok(messages[0].text.includes(title));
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
    /**
     * @param {string[]} projects - Current grants
     * @returns {Promise<Person>}
     */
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
    h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
    });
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

  it('sends dm-only notices under the message header, once per person', async () => {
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
    assert.equal(
      all[0]?.text,
      '\u{1F4AC} *Message*\njust for you\n\n_00:00 UTC_'
    );
    assert.equal(groups(h, 'wa').length + groups(h, 'wa2').length, 0);
  });

  it('retries private delivery once the route recovers', async () => {
    h = await createHarness({
      messaging: {
        notifications: { defaults: { errors: 'immediate' } },
        web: { enabled: false },
      },
    });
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
    h = await createHarness({
      messaging: { progress: { level: 'normal' }, rateLimit: { perHour: 2 } },
    });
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
      messaging: {
        progress: { level: 'normal' },
        web: { enabled: false },
        rateLimit: { perHour: 2 },
      },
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
    /**
     * @param {string} id - The channel
     * @returns {string} A message, as that channel gets it.
     */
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

it('a hanging push submission leaves the chat digest free to run', async () => {
  h = await createHarness({ messaging: { web: { enabled: true } } });
  h.setLeader(true);
  const { services, clock, hub } = h;
  const owner = await services.people.get('Alice');
  const { sessionId } = await testSession(services, {
    personId: owner.id,
    credentialId: 'push',
    userLabel: 'desk',
  });
  await services.pushDevices.enroll(owner.id, hash('sha256', sessionId), {
    endpoint: 'https://fcm.googleapis.com/wp/private',
    label: 'desk',
    unread: [],
    keys: {
      auth: Buffer.alloc(16).toString('base64url'),
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
    },
  });
  await services.kv.set('notification-delivery', `person:${owner.id}`, {
    action: 'delivery',
    kinds: ['request'],
    channels: ['web'],
    start: 0,
    end: 0,
  });
  await services.requests.post({
    fromLabel: 'test',
    source: 'cli',
    text: 'May I have the access token?',
  });
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pushing = deliverPush({
    services,
    clock,
    hub,
    log: createLogger({ level: 'silent' }),
    fetch: async () => {
      started.resolve(undefined);
      await pending.promise;
      return new Response();
    },
  });
  await started.promise;
  try {
    await deliverInbox({
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    });
    const messages = await services.webChat.list(owner.id);
    assert.equal(messages.length, 1);
  } finally {
    pending.resolve(undefined);
    await pushing;
  }
});
