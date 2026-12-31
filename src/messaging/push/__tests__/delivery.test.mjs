import assert from 'node:assert/strict';
import { createECDH, hash } from 'node:crypto';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { testSession } from '#api/auth/__tests__/session-case.mjs';
import { createLogger } from '#core/logger.mjs';
import { recordBatch } from '#services/notification-digests.mjs';
import {
  inboxOf,
  notificationChange,
  notifications,
} from '#services/notifications.mjs';
import { fromJson } from '#store/columns.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import {
  categoryEdit,
  localDelivery,
  utcDelivery,
} from '#web/lib/delivery.mjs';

import { deliverPush, testDevice } from '../delivery.mjs';

/** @import {Device} from '#services/push-devices.mjs' */
/** @import {Person,Services} from '#services/types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Hub} from '../../hub.mjs' */
/** @import {MessagingSettings} from '../../types.d.ts' */
const endpoint = 'https://fcm.googleapis.com/wp/secret';
const keys = {
  p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
  auth: Buffer.alloc(16).toString('base64url'),
};
const input = { endpoint, keys, label: 'desk' };

/** Sweep once with the given election, service and instance schedule.
 * @param {TestServices} t - Store fixture
 * @param {typeof fetch} request - Push service
 * @param {{leading?:()=>Promise<boolean>,rules?:MessagingSettings['notifications']}} [options]
 * - Election and instance-wide rules
 * @returns {Promise<void>} Once every browser has its outcome
 */
const deliver = (
  { services, clock },
  request,
  { leading = async () => true, rules } = {}
) =>
  deliverPush({
    services,
    clock,
    fetch: request,
    log: createLogger({ level: 'silent' }),
    hub: /** @type {Hub} */ (
      /** @type {unknown} */ ({
        leading,
        timezone: () => 'UTC',
        messagingSettings: () => ({
          notifications: rules,
          progress: { level: 'attention', dailyBrief: null },
        }),
      })
    ),
  });
for (const driver of DRIVERS) {
  /** Set up a real inbox and session.
   * @param {TestServices} t - Store fixture
   * @returns {Promise<{
   * s:Services,w:Services['webSessions'],other:Person,person:Person,id:string,
   * sessionId:string,digest:string,owner:string,device:Device,calls:string[],
   * row:()=>ReturnType<TestServices['store']['get']>,
   * enroll:(value?:typeof input)=>Promise<Device>,
   * post:()=>ReturnType<Services['requests']['post']>,
   * sweep:(status?:number,leading?:()=>Promise<boolean>)=>Promise<void>
   * }>} The enrolled person, session and fake service
   */
  async function setup(t) {
    const { services: s, clock, store } = t;
    const { people, webSessions: w, pushDevices: p } = s;
    const person = await people.create({ name: 'Ann', roles: ['owner'] });
    const other = await people.create({ name: 'Bob', roles: ['owner'] });
    const id = person.id;
    const { sessionId } = await testSession(s, {
      personId: id,
      credentialId: 'a',
      userLabel: 'desk',
      ttlMs: 1000,
    });
    await testSession(s, {
      personId: other.id,
      credentialId: 'b',
      userLabel: 'phone',
    });
    const digest = hash('sha256', sessionId);
    const owner = `person:${id}`;
    const enroll = async (value = input) => {
      const { items } = await inboxOf(s, person, clock.now());
      return p.enroll(id, digest, {
        ...value,
        unread: items.filter(i => !i.read).map(i => i.key),
      });
    };
    const device = await enroll();
    const row = () =>
      store.get('SELECT * FROM push_devices WHERE id = ?', [device.id]);
    const post = () =>
      s.requests.post({
        fromLabel: 'test',
        source: 'cli',
        text: 'May I have the access token?',
      });
    /** @type {string[]} */
    const calls = [];
    /** @param {number} [status] - Service response
     * @param {()=>Promise<boolean>} [leading] - Election
     * @returns {Promise<void>} A single delivery sweep
     */
    const sweep = (status = 201, leading = async () => true) =>
      deliver(
        t,
        async url => {
          calls.push(String(url));
          if (!status) {
            throw new DOMException('private', 'TimeoutError');
          }
          return new Response(null, {
            status,
            headers: { 'retry-after': '120' },
          });
        },
        { leading }
      );
    return {
      s,
      w,
      person,
      id,
      owner,
      other,
      sessionId,
      digest,
      device,
      row,
      enroll,
      post,
      calls,
      sweep,
    };
  }
  for (const event of [
    'revoke',
    'revokeByHash',
    'revokeAll',
    'removeCredential',
    'updateCredential',
    'removePerson',
    'confirm',
    'same',
    'different',
    'groups',
  ]) {
    it(`${driver} device lifetime on ${event}`, async () => {
      await using t = await createTestServices({ driver });
      const { s, w, id, other, sessionId, digest, row, post, calls, sweep } =
        await setup(t);
      switch (event) {
        case 'revoke':
          await w.revoke(sessionId);
          break;
        case 'revokeByHash':
          await w.revokeByHash(digest);
          break;
        case 'revokeAll':
          await w.revokeAll();
          break;
        case 'removeCredential':
          await w.removeCredential('a');
          break;
        case 'updateCredential':
          await w.updateCredential('a', { personId: other.id });
          break;
        case 'removePerson':
          await s.people.remove(id);
          break;
        case 'groups':
          await s.people.update(id, { groups: [] });
          await post();
          await sweep();
          assert.equal(calls.length, 0);
          break;
        case 'confirm': {
          const renewed = await w.confirm(sessionId, {
            ttlMs: 1000,
            personId: id,
          });
          assert.ok(renewed);
          const moved = await row();
          assert.equal(moved?.session_hash, hash('sha256', renewed.sessionId));
          await w.revoke(renewed.sessionId);
          break;
        }
        case 'same':
        case 'different': {
          const next = await w.create({
            previous: sessionId,
            credentialId: event === 'same' ? 'a' : 'b',
            ttlMs: 1000,
          });
          if (event === 'same') {
            const moved = await row();
            assert.equal(moved?.session_hash, hash('sha256', next.sessionId));
            await w.revoke(next.sessionId);
          }
          break;
        }
      }
      const current = await row();
      assert.ok(!current);
    });
  }
  for (const event of ['expired', 'pruned']) {
    it(`${driver} still delivers after the session is ${event}`, async () => {
      await using t = await createTestServices({ driver });
      const { w, sessionId, post, sweep, calls } = await setup(t);
      t.clock.advance(2000);
      if (event === 'expired') {
        await w.verify(sessionId, { ttlMs: 1000 });
      } else {
        await w.pruneExpired();
      }
      await post();
      await sweep();
      assert.deepEqual(calls, [endpoint]);
    });
  }
  for (const [choice, delivered] of /** @type {const} */ ([
    ['legacy', true],
    ['Off', false],
    ['Only critical', false],
    ['All', true],
  ])) {
    it(`${driver} applies browser approval categories: ${choice}`, async () => {
      await using t = await createTestServices({ driver });
      const { s, owner, sweep, calls, person } = await setup(t);
      const previous = {
        channels: ['discord'],
        kinds: ['approval', 'request'],
        onlyCritical: ['request'],
        byChannel: { discord: { kinds: ['job'], intervalMinutes: 60 } },
        start: 0,
        end: 0,
      };
      await s.kv.set('notification-delivery', owner, {
        action: 'delivery',
        ...previous,
      });
      if (choice !== 'legacy') {
        const draft = localDelivery(previous);
        const edit = categoryEdit(draft, ['web', 'discord'], 'push', {
          kind: 'approval',
          value: choice,
        });
        const change = notificationChange.parse(
          utcDelivery({ ...draft, ...edit })
        );
        assert.equal(change.action, 'delivery');
        const { delivery } = await notifications(
          s,
          {
            owner,
            person,
            projectIds: null,
            recipientId: person.id,
            admin: true,
          },
          t.clock.now(),
          { cursor: 0, limit: 1, change }
        );
        assert.deepEqual(delivery?.byChannel, {
          web: { kinds: previous.kinds, onlyCritical: previous.onlyCritical },
          ...previous.byChannel,
        });
      }
      await s.approvals.create({
        kind: 'git.push',
        summary: 'push',
        requestedBy: 'test',
        timeoutSec: 600,
      });
      await sweep();
      assert.deepEqual(calls, delivered ? [endpoint] : []);
    });
  }

  it(`${
    driver
  } enforces ten, preserves preferences and deduplicates per endpoint`, async () => {
    await using t = await createTestServices({ driver });
    const { s, enroll, owner, device } = await setup(t);
    const prefs = await s.kv.get('notification-delivery', owner);
    // What Profile shows as on before anything is saved.
    assert.deepEqual(prefs.kinds, localDelivery().kinds);
    assert.deepEqual(prefs.channels, []);
    await s.kv.set('notification-delivery', owner, { ...prefs, kinds: [] });
    for (let i = 1; i < 10; i++) {
      await enroll({ ...input, endpoint: endpoint + i });
    }
    await assert.rejects(enroll({ ...input, endpoint: `${endpoint}x` }), {
      code: 'E_CONFLICT',
    });
    const replaced = await enroll({ ...input, label: 'new' });
    assert.equal(replaced.id, device.id);
    const after = await s.kv.get('notification-delivery', owner);
    assert.deepEqual(after.kinds, []);
  });
  for (const status of [410, 404, 403, 401, 400, 413, 429, 500, 302, 0]) {
    it(`${driver} handles status ${status}`, async () => {
      await using t = await createTestServices({ driver });
      const { post, calls, sweep, row } = await setup(t);
      await post();
      await sweep(status);
      await sweep();
      assert.deepEqual(calls, [endpoint]);
      const after = await row();
      if ([410, 404].includes(status)) {
        assert.ok(!after);
      } else if ([400, 401, 403, 413].includes(status)) {
        assert.equal(after?.broken, 1);
      } else {
        assert.equal(
          Number(after?.retry_at),
          t.clock.now() + (status ? 120000 : 60000)
        );
        t.clock.advance(120000);
        await sweep();
        assert.equal(calls.length, 2);
      }
    });
  }
  it(`${driver} rechecks leadership and skips unreadable devices`, async () => {
    await using t = await createTestServices({ driver });
    const { s, id, device, post, calls, sweep, row } = await setup(t);
    await post();
    let checks = 0;
    await sweep(201, async () => ++checks === 1);
    await t.store.run("UPDATE push_devices SET sealed = 'bad'");
    await sweep();
    const kept = await row();
    assert.ok(kept);
    assert.equal(calls.length, 0);
    const [unreadable] = await s.pushDevices.list(id);
    assert.equal(unreadable?.broken, true);
    for (const sql of [
      'UPDATE push_devices SET broken = 0',
      'UPDATE push_devices SET broken = 1',
    ]) {
      await t.store.run(sql);
      await assert.rejects(testDevice(s, id, device.id), {
        code: 'E_CONFLICT',
      });
    }
  });
  it(`${driver} follows the instance's quiet hours and category rules`, async () => {
    await using t = await createTestServices({ driver });
    const { post, sweep, calls } = await setup(t);
    await post();
    const hour = new Date(t.clock.now()).getUTCHours();
    /** @param {number} offset - Hours from now
     * @returns {string} Clock time */
    const at = offset => `${String((hour + offset) % 24).padStart(2, '0')}:00`;
    let sent = 0;
    for (const rules of [
      { quietStart: at(0), quietEnd: at(1) },
      { defaults: { questions: 'never' } },
      { defaults: { questions: '30m' } },
    ]) {
      await deliver(
        t,
        async () => {
          sent++;
          return new Response();
        },
        { rules }
      );
    }
    assert.equal(sent, 0);
    await sweep();
    assert.equal(calls.length, 1);
  });
  it(`${driver} reaches everybody else when one inbox cannot be read`, async c => {
    await using t = await createTestServices({ driver });
    const { s, id, other, post, sweep, calls } = await setup(t);
    const theirs = `${endpoint}2`;
    const { sessionId } = await s.webSessions.create({
      credentialId: 'b',
      ttlMs: 1000,
    });
    await s.pushDevices.enroll(other.id, hash('sha256', sessionId), {
      ...input,
      endpoint: theirs,
      unread: [],
    });
    await post();
    const { get } = s.people;
    c.mock.method(
      s.people,
      'get',
      /** @type {typeof get} */ (
        (person, options) =>
          person === id
            ? Promise.reject(new Error('unreadable'))
            : get(person, options)
      )
    );
    await sweep();
    assert.deepEqual(calls, [theirs]);
  });
  it(`${driver} does not wait for one browser before the next`, async () => {
    await using t = await createTestServices({ driver });
    const { enroll, post } = await setup(t);
    await enroll({ ...input, endpoint: `${endpoint}2` });
    await post();
    const both = Promise.withResolvers();
    let open = 0;
    await deliver(t, async () => {
      open += 1;
      if (open === 2) {
        both.resolve(undefined);
      }
      await Promise.race([both.promise, delay(1000)]);
      assert.equal(open, 2);
      return new Response();
    });
    const rows = await t.store.all('SELECT last_sent_at FROM push_devices');
    assert.ok(rows.every(row => row.last_sent_at !== null));
  });
  for (const scenario of [
    'unchanged legacy group',
    'newer occurrence after legacy acknowledgement',
    'exact occurrence marker',
  ]) {
    it(`${driver} reconciles browser push history: ${scenario}`, async () => {
      await using t = await createTestServices({ driver });
      const { s, device, id, owner, person, sweep, calls } = await setup(t);
      const prefs = await s.kv.get('notification-delivery', owner);
      await s.kv.set('notification-delivery', owner, {
        ...prefs,
        kinds: ['alert'],
      });
      const alert = () =>
        s.eventsLog.append('alert', {
          data: { level: 'error', kind: 'test.error', text: 'Repeated alert' },
        });
      await alert();
      t.clock.advance(1);
      await alert();
      const inbox = await inboxOf(s, person, t.clock.now());
      const group = inbox.items.find(item => item.kind === 'alert');
      assert.equal(group?.occurrences, 2);
      const older = group.history?.[0]?.key;
      assert.ok(older);
      if (scenario === 'exact occurrence marker') {
        await s.pushDevices.acknowledge(id, device.id, [group.key]);
      } else {
        await t.store.run(
          'UPDATE push_devices SET sent = ?, last_sent_at = ? WHERE id = ?',
          [JSON.stringify([group.key]), t.clock.now(), device.id]
        );
      }
      t.clock.advance(600000);
      if (scenario === 'newer occurrence after legacy acknowledgement') {
        await alert();
      }
      const expected = scenario === 'unchanged legacy group' ? 0 : 1;
      await sweep();
      assert.equal(calls.length, expected);
      const [known] = await s.pushDevices.due(id);
      assert.ok(known?.seen.has(older));
      assert.equal(
        known.seen.size,
        scenario === 'newer occurrence after legacy acknowledgement' ? 3 : 2
      );
      t.clock.advance(600000);
      await sweep();
      assert.equal(calls.length, expected);
    });
  }

  for (const site of [
    'chat digest',
    'browser enrollment',
    'browser delivery',
  ]) {
    it(`${driver} appends delivery history with retired notices: ${site}`, async () => {
      await using t = await createTestServices({ driver });
      const { s, id, owner, device, person, digest, post, sweep, calls, row } =
        await setup(t);
      await post();
      await post();
      const waiting = async () => {
        const { items } = await inboxOf(s, person, t.clock.now());
        return items.filter(item => item.kind === 'request' && !item.read);
      };
      const original = await waiting();
      const live = original.map(({ key }) => key);
      assert.equal(live.length, 2);
      const gone = Array.from({ length: 998 }, (_, i) => hash('md5', `${i}`));
      const legacy = [...live, ...gone];
      const channel = `${owner}:web`;
      const scope = site === 'chat digest' ? channel : device.id;
      if (site === 'chat digest') {
        await s.kv.set('notification-sent', channel, legacy);
      } else {
        await t.store.run('UPDATE push_devices SET sent = ? WHERE id = ?', [
          JSON.stringify(legacy),
          device.id,
        ]);
      }

      // Each accepted notice leaves the inbox before the next write.
      for (let i = 0; i < 2; i++) {
        if (site !== 'browser enrollment') {
          t.clock.advance(600000);
        } else {
          t.clock.advance(1);
        }
        const request = await post();
        const [fresh] = await waiting();
        assert.ok(fresh.path.endsWith(request.id));
        if (site === 'chat digest') {
          await recordBatch(t, channel, {
            channel: 'web',
            queue: {},
            sent: [{ row: fresh, keys: [fresh.key] }],
          });
        } else if (site === 'browser enrollment') {
          await s.pushDevices.enroll(id, digest, {
            ...input,
            unread: [fresh.key],
          });
        } else {
          await sweep();
        }
        await s.requests.close(request.id, { by: 'test' });
        const remaining = await waiting();
        assert.ok(!remaining.some(item => item.key === fresh.key));
      }
      if (site !== 'chat digest') {
        await sweep();
      }
      assert.equal(calls.length, site === 'browser delivery' ? 2 : 0);
      if (site === 'chat digest') {
        const saved = await s.kv.get('notification-sent', channel);
        assert.deepEqual(saved, legacy);
      } else {
        const saved = await row();
        assert.deepEqual(fromJson(saved?.sent, []), legacy);
      }
      const rows = await t.store.all(
        'SELECT occurrence FROM notification_delivery_markers WHERE scope = ?',
        [scope]
      );
      assert.equal(rows.length, 2);
      if (site === 'chat digest') {
        const saved = await s.digestHistory.read(channel);
        assert.equal(saved.length, 1002);
        assert.ok(live.every(key => saved.includes(key)));
      } else {
        const [known] = await s.pushDevices.due(id);
        assert.equal(known?.seen.size, 1002);
        assert.ok(live.every(key => known.seen.has(key)));
      }
    });
  }
  it(`${
    driver
  } filters read, muted, snoozed, disabled, quiet and inaccessible notices`, async () => {
    await using t = await createTestServices({ driver });
    const { s, person, id, owner, calls, sweep } = await setup(t);
    const project = await createProject(s);
    const job = await s.queue.enqueue(
      { project: project.id, title: 'Private', prompt: 'work' },
      { by: 'test' }
    );
    await s.eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: { level: 'error', kind: 'ci.failed', text: 'Red' },
    });
    const inbox = await inboxOf(s, person, t.clock.now());
    const ci = inbox.items.find(item => item.kind === 'ci');
    assert.ok(ci);
    assert.ok(inbox.delivery);
    const prefs = { ...inbox.delivery, kinds: ['ci'] };
    const hour = new Date(t.clock.now()).getUTCHours();
    for (const value of [
      undefined,
      { ...prefs, kinds: [] },
      { ...prefs, start: hour, end: (hour + 1) % 24 },
    ]) {
      await s.kv.set('notification-delivery', owner, value);
      await sweep();
    }
    await s.kv.set('notification-delivery', owner, prefs);
    for (const action of /** @type {const} */ ([
      'read',
      '1h',
      'unread',
      'mute',
      'unmute',
    ])) {
      await notifications(
        s,
        { person, owner, projectIds: null, admin: true },
        t.clock.now(),
        {
          limit: 500,
          cursor: 0,
          change:
            action === 'mute' || action === 'unmute'
              ? { action, kind: 'ci' }
              : { action, key: ci.key },
        }
      );
      if (action !== 'unread' && action !== 'unmute') {
        await sweep();
      }
    }
    await s.people.update(id, {
      roles: ['member'],
      permissions: { actions: ['ask'], projects: [] },
    });
    await sweep();
    assert.equal(calls.length, 0);
    await s.people.update(id, { roles: ['owner'], permissions: null });
    await sweep();
    assert.equal(calls.length, 1);
  });
  it(`${
    driver
  } coalesces 50 failures per device, skips backlog and defers ordinary items but not approvals`, async () => {
    await using t = await createTestServices({ driver });
    const { s, owner, post, enroll, sweep, calls } = await setup(t);
    const prefs = await s.kv.get('notification-delivery', owner);
    await s.kv.set('notification-delivery', owner, {
      ...prefs,
      kinds: [...prefs.kinds, 'job'],
    });
    await post();
    await enroll();
    await sweep();
    assert.equal(calls.length, 0);
    const project = await createProject(s);
    const enqueue = () =>
      s.queue.enqueue(
        { project: project.id, title: 'Build', prompt: 'work' },
        { by: 'test' }
      );
    for (let i = 0; i < 50; i++) {
      await enqueue();
      const job = await s.queue.lease({ nodeId: 'node' });
      assert.ok(job);
      await s.queue.fail(job.id, job.leaseToken, {
        error: 'failed',
        retryable: false,
      });
    }
    await sweep();
    await sweep();
    assert.deepEqual(calls, [endpoint]);
    await enroll({ ...input, endpoint: `${endpoint}2` });
    const parked = await enqueue();
    await s.queue.park(parked.id, { by: 'test' });
    await sweep();
    assert.deepEqual(calls, [endpoint, `${endpoint}2`]);
    await s.approvals.create({
      kind: 'git.push',
      summary: 'push',
      requestedBy: 'test',
      timeoutSec: 600,
    });
    await sweep();
    assert.equal(calls.length, 4);
    t.clock.advance(600000);
    await sweep();
    assert.equal(calls.length, 5);
  });
}
