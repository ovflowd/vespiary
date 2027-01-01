import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { DAY_MS } from '#core/constants.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { proveAccounts } from '#test/proven.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import {
  bare,
  cleanupHarness,
  dms,
  groups,
  pausedAdapter,
  pausedSlack,
  settlesBeforeTimeout,
} from './delivery-helpers.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { HumanRequest } from '../../services/request-types.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

/**
 * Opens a private request for Carol and a second request at the given address.
 *
 * @param {Harness} harness - The active harness
 * @param {Parameters<Harness['receive']>[0]} second - The other chat message
 * @returns {Promise<(text: string) => HumanRequest | undefined>}
 */
const twoRequests = async (harness, second) => {
  await harness.receive({
    from: PHONES.carol,
    chatKind: 'dm',
    chatId: PHONES.carol,
    text: 'question one',
  });
  await harness.receive(second);
  const requests = await harness.services.requests.listOpen();

  return (/** @type {string} */ text) =>
    requests.find(request => request.text.includes(text));
};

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
    assert.match(
      answer?.text ?? '',
      /^\u{1F4AC} \*Reply\*\nYes\.\n\n_00:00 UTC_$/u
    );
    assert.equal(groups(h).length, 0);
  });

  it('seals a private answer and relays it and its context as plain text', async () => {
    h = await createHarness();
    await h.receive({
      from: PHONES.bob,
      chatKind: 'dm',
      chatId: PHONES.bob,
      text: 'are you there?',
    });
    const [request] = await h.services.requests.listOpen();
    assert.ok(request);
    await h.services.requests.reply(request.id, 'Here I am.', {
      by: 'orchestrator',
    });
    await h.hub.sweepReplies();
    assert.equal(bare(dms(h).at(-1)?.text ?? ''), 'Here I am.');
    const stored = await h.store.get(
      "SELECT value FROM kv WHERE namespace = 'messaging-dm-last'"
    );
    assert.doesNotMatch(String(stored?.value), /Here I am/);
    const bob = String(request.personId);
    const last = await h.services.privateText.lastDm(`wa:${bob}`);
    assert.equal(last?.text, 'Here I am.');
  });

  it('sends no notice in place of a new answer it cannot open', async () => {
    h = await createHarness();
    const { services, store, hub } = h;
    await h.receive({
      from: PHONES.bob,
      chatKind: 'dm',
      chatId: PHONES.bob,
      text: 'are you there?',
    });
    const [request] = await services.requests.listOpen();
    assert.ok(request);
    // A running hub would send the answer as it is written.
    await hub.stop();
    const sealed = await services.requests.reply(request.id, 'the answer', {
      by: 'orchestrator',
    });
    // Its bytes no longer open, though this node's key is the one for chats.
    await store.run('UPDATE replies SET text_sealed = ? WHERE id = ?', [
      createSecrets(Buffer.alloc(32, 9)).sealToString('lost', 'reply'),
      sealed.id,
    ]);
    await hub.start();
    await waitUntil(
      () => hub.runtime('wa')?.platform?.status().status === 'connected'
    );

    await h.hub.sweepReplies();

    assert.ok(!dms(h).some(item => /Cannot be read/.test(item.text)));
    const row = await store.get(
      'SELECT delivered_at FROM replies WHERE id = ?',
      [sealed.id]
    );
    assert.equal(row?.delivered_at, null);
  });

  it('holds an answer it cannot open, and sends the later one in the same chat', async () => {
    h = await createHarness();
    const { services, store, clock, hub } = h;
    for (const text of ['question one', 'question two']) {
      await h.receive({
        from: PHONES.bob,
        chatKind: 'dm',
        chatId: PHONES.bob,
        text,
      });
    }
    const [first, second] = await services.requests.listOpen();
    assert.ok(first && second);
    // A running hub would send each answer as it is written.
    await hub.stop();
    const sealed = await services.requests.reply(first.id, 'first answer', {
      by: 'orchestrator',
    });
    const other = createSecrets(Buffer.alloc(32, 9));
    await store.run('UPDATE replies SET text_sealed = ? WHERE id = ?', [
      other.sealToString('lost', `reply:${sealed.id}:${first.id}`),
      sealed.id,
    ]);
    await services.kv.set('private-text', 'key-id', other.keyId);
    await services.privateText.claim({ keyCreated: false });
    await services.requests.reply(second.id, 'second answer', {
      by: 'orchestrator',
    });
    await hub.start();
    await waitUntil(
      () => hub.runtime('wa')?.platform?.status().status === 'connected'
    );
    const delivered = async () => {
      const row = await store.get(
        'SELECT delivered_at FROM replies WHERE id = ?',
        [sealed.id]
      );
      return row?.delivered_at;
    };

    await h.hub.sweepReplies();
    const sent = dms(h).map(item => bare(item.text));
    assert.ok(sent.includes('second answer'));
    assert.ok(!sent.some(text => /first answer|Cannot be read/.test(text)));
    clock.advance(3 * DAY_MS);
    await h.hub.sweepReplies();
    const held = await delivered();
    assert.equal(held, null);

    // With the right key, one it cannot open ages out as any other.
    await services.kv.delete('private-text', 'key-id');
    await services.privateText.claim({ keyCreated: false });
    await h.hub.sweepReplies();
    const aged = await delivered();
    assert.notEqual(aged, null);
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
    const requestByText = await twoRequests(h, {
      from: PHONES.bob,
      chatKind: 'dm',
      chatId: PHONES.bob,
      text: 'question two',
    });
    h.platform().memory.refuseDm(PHONES.carol);
    await h.services.requests.reply(
      /** @type {any} */ (requestByText('question one')).id,
      'one',
      { by: 'orchestrator' }
    );
    h.clock.advance(1000);
    await h.services.requests.reply(
      /** @type {any} */ (requestByText('question two')).id,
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
    const requestByText = await twoRequests(h, {
      from: PHONES.bob,
      text: '@bot question two',
      mentionsBot: true,
    });
    h.platform().memory.setStatus('connecting');
    await h.services.requests.reply(
      /** @type {any} */ (requestByText('question one')).id,
      'one',
      { by: 'orchestrator' }
    );
    h.clock.advance(1000);
    await h.services.requests.reply(
      /** @type {any} */ (requestByText('question two')).id,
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
    const completed = await settlesBeforeTimeout(sweeping);
    assert.equal(completed, true);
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

/**
 * @param {boolean} dm - The channel can send DMs
 * @returns {"This answer is private." | "Open a private chat for this answer."}
 */
const groupAcknowledgment = dm =>
  dm ? 'This answer is private.' : 'Open a private chat for this answer.';

/**
 * @param {boolean} group - Whether the reply starts in the group
 * @returns {{ from: string; chatKind: "group"; chatId: string; } | { from: string; chatKind: "dm"; chatId: string; }}
 */
const replyOrigin = group =>
  group
    ? { from: '456', chatKind: /** @type {const} */ ('group'), chatId: '789' }
    : { from: '456', chatKind: /** @type {const} */ ('dm'), chatId: '456' };

/**
 * @param {string} scenario - Change to apply between transport attempts
 * @returns {"Discord DM lookup" | "Discord HTTP retry"}
 */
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
      await proveAccounts(services, bob.id, harness.store);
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
              groups(harness, 'dc').map(item => bare(item.text)),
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
