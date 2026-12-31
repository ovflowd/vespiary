import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { createEventBus } from '#core/events.mjs';
import { dispatchChatCommand } from '#messaging/commands.mjs';
import { createPlatform } from '#messaging/platforms/web.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { MAX_CONVERSATIONS } from '../constants.mjs';
/** @import { RunResult } from '#store/types.d.ts' */

for (const driver of DRIVERS) {
  it(`filters legacy queue ranks and counts before paging upgraded chat (${driver})`, async () => {
    await using t = await createTestServices({ driver, migrate: false });
    await migrate(t.store, {
      migrations: MIGRATIONS.filter(
        m =>
          ![
            '047_legacy_chat_aggregates',
            '048_chat_reply_permissions',
          ].includes(m.id)
      ),
    });
    const { people, webChat, queue } = t.services;
    const visible = await createProject(t.services, 'visible');
    const hidden = await createProject(t.services, 'hidden');
    const person = await people.create({
      name: 'Reader',
      roles: ['member'],
      permissions: { actions: ['ask'], projects: [visible.id] },
    });
    const actor = { by: 'test' };
    const job = await queue.enqueue(
      { project: visible.id, title: 'Visible', prompt: 'work' },
      actor
    );
    await queue.enqueue(
      { project: hidden.id, title: 'Hidden', prompt: 'work', priority: 1 },
      actor
    );
    const base = /** @type {const} */ ({
      personId: person.id,
      direction: 'out',
      kind: 'text',
    });
    const help = await t.store.get(
      `INSERT INTO web_chat_messages (person_id, direction, kind, text, parts, created_at, required_projects)
       VALUES (?, 'out', 'text', '**Commands**', '[]', ?, '[]') RETURNING id`,
      [person.id, t.clock.now()]
    );
    for (const text of [
      '🧠 **Orchestrator** idle\n⚙️ **Jobs** 0 running, 2 queued, 0 parked',
      `**Queue** (1)\n2. \`${job.id.slice(-6)}\` Visible`,
      '**Running** (0)\n_none_\n**Recently finished**\n_none_',
      `Moved \`${job.id.slice(-6)}\` bottom, now #2.`,
      `**Visible** \`${job.id}\`\nState queued, priority 0, attempt 0/3, codex`,
      `Cancelled \`${job.id.slice(-6)}\` Visible.`,
      'Cleared 1 queued job(s).',
    ]) {
      await t.store.run(
        `INSERT INTO web_chat_messages
         (person_id, direction, kind, text, parts, created_at, required_projects)
         VALUES (?, 'out', 'text', ?, '[]', ?, ?)`,
        [person.id, text, t.clock.now(), JSON.stringify([visible.id])]
      );
    }

    await migrate(t.store);
    const history = await webChat.list(person.id, {
      limit: 1,
      view: 'conversation',
    });
    assert.deepEqual(
      history.map(row => row.text),
      ['**Commands**']
    );
    const after = await webChat.list(person.id, { after: Number(help?.id) });
    assert.deepEqual(after, []);
    const state = await webChat.readState(person.id, 'conversation');
    assert.equal(state.unread, 1);

    for (const [name, pattern] of /** @type {const} */ ([
      ['status', /1 queued/],
      ['queue', /\*\*Queue\*\* \(1\)\n1\. .*Visible/],
    ])) {
      const visibility = {};
      const text = await dispatchChatCommand(
        {
          services: t.services,
          person,
          platform: 'web',
          channelId: 'web',
          now: t.clock.now(),
        },
        { name, args: [] },
        visibility
      );
      assert.match(text ?? '', pattern);
      const fresh = await webChat.append({
        ...base,
        ...visibility,
        text: text ?? '',
      });
      const latest = await webChat.list(person.id, { limit: 1 });
      assert.deepEqual(latest, [fresh]);
    }
  });

  it(`hides untagged project-scoped command errors before paging and counting (${driver})`, async () => {
    await using t = await createTestServices({ driver, migrate: false });
    await migrate(t.store, {
      migrations: MIGRATIONS.filter(m => m.id !== '048_chat_reply_permissions'),
    });
    const { people, webChat, queue } = t.services;
    const project = await createProject(t.services, 'private');
    const person = await people.create({
      name: 'Reader',
      roles: ['member'],
      permissions: { actions: ['queue', 'request'], projects: [project.id] },
    });
    const actor = { by: 'test' };
    const job = await queue.enqueue(
      { project: project.id, title: 'Private job', prompt: 'work' },
      actor
    );
    await queue.park(job.id, actor);
    const error = `Could not do that: only queued jobs can be moved (job ${job.id} is parked)`;
    const linked = await t.store.get(
      `INSERT INTO web_chat_messages
       (person_id, direction, kind, text, parts, created_at, project_id, request_id)
       VALUES (?, 'out', 'text', 'Request reply', '[]', ?, ?, 'request') RETURNING id`,
      [person.id, t.clock.now(), project.id]
    );
    for (const [projectId, requiredProjects] of [
      [project.id, null],
      [null, JSON.stringify([project.id])],
    ]) {
      await t.store.run(
        `INSERT INTO web_chat_messages
         (person_id, direction, kind, text, parts, created_at, project_id, required_projects)
         VALUES (?, 'out', 'text', ?, '[]', ?, ?, ?)`,
        [person.id, error, t.clock.now(), projectId, requiredProjects]
      );
    }

    await migrate(t.store);
    await people.update(person.id, {
      permissions: { actions: ['request'], projects: [project.id] },
    });
    const page = await webChat.list(person.id, {
      limit: 1,
      view: 'conversation',
    });
    assert.deepEqual(
      page.map(row => row.text),
      ['Request reply']
    );
    const after = await webChat.list(person.id, { after: Number(linked?.id) });
    assert.deepEqual(after, []);
    const state = await webChat.readState(person.id, 'conversation');
    assert.equal(state.unread, 1);
  });

  it(`filters all job command replies before paging and counting after job-view revocation (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { people, webChat, queue } = t.services;
    const project = await createProject(t.services, 'private');
    const person = await people.create({
      name: 'Reader',
      roles: ['member'],
      permissions: { actions: ['ask', 'request'], projects: [project.id] },
    });
    const job = await queue.enqueue(
      { project: project.id, title: 'Private job', prompt: 'work' },
      { by: 'test' }
    );
    const platform = createPlatform(
      /** @type {any} */ ({ webChat, events: t.events })
    );
    await platform.start();
    for (const name of ['help', 'job', 'jobs', 'status', 'queue']) {
      const visibility = {};
      const text = await dispatchChatCommand(
        {
          services: t.services,
          person,
          platform: 'web',
          channelId: 'web',
          now: t.clock.now(),
        },
        { name, args: name === 'job' ? [job.id] : [] },
        visibility
      );
      assert.ok(text);
      await platform.sendDm({ ...visibility, to: person.id, text });
    }
    const before = await webChat.list(person.id);
    assert.equal(before.length, 5);
    assert.match(before[1].text, /Private job/);
    await people.update(person.id, {
      permissions: { actions: ['request'], projects: [project.id] },
    });
    const page = await webChat.list(person.id, {
      limit: 1,
      view: 'conversation',
    });
    assert.deepEqual(page, before.slice(0, 1));
    const after = await webChat.list(person.id, { after: before[0].id });
    assert.deepEqual(after, []);
    const state = await webChat.readState(person.id, 'conversation');
    assert.equal(state.unread, 1);
  });

  describe(`web chat service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {string} */
    let personId;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      const person = await t.services.people.create({
        name: 'Max',
        roles: ['owner'],
      });
      personId = person.id;
    });
    afterEach(() => t.cleanup());

    /**
     * Records an upload of the person.
     *
     * @param {string} path - Where it is stored
     * @returns {ReturnType<typeof t.services.webChat.addUpload>} The upload
     */
    const addUpload = path =>
      t.services.webChat.addUpload({
        personId,
        kind: 'image',
        path,
        mime: 'image/png',
        size: 3,
        original: 'a.png',
      });

    /** Marks the person's rows as stored before access metadata existed.
     * @returns {Promise<RunResult>} */
    const makeLegacy = () =>
      t.store.run(
        'UPDATE web_chat_messages SET required_projects = NULL WHERE person_id = ?',
        [personId]
      );

    it('retains old digests without replaying them or hiding linked replies', async () => {
      const chat = t.services.webChat;
      const message = /** @type {const} */ ({
        personId,
        direction: 'out',
        kind: 'text',
        text: 'critical · Private project · failed',
      });
      const digest = await chat.append(message);
      await chat.append({
        ...message,
        kind: 'notice',
        text: 'info · Truncated ·',
      });
      await chat.append({
        ...message,
        requestId: '',
        text: 'warning · Truncated',
      });
      await t.store.run(
        "UPDATE web_chat_messages SET required_projects = NULL WHERE direction = 'out'"
      );
      const reply = await chat.append({ ...message, requestId: 'r_demo' });
      const thread = await chat.list(personId);
      assert.deepEqual(thread, [reply]);
      const notices = await chat.notices(personId);
      assert.deepEqual(notices, []);
      const read = await chat.readState(personId);
      assert.equal(read.unread, 1);
      const stored = await t.store.get(
        'SELECT text FROM web_chat_messages WHERE id = ?',
        [digest.id]
      );
      assert.equal(stored?.text, digest.text);
    });

    it('withholds untagged job answers from owners and preserves request replies', async () => {
      const chat = t.services.webChat;
      const base = /** @type {const} */ ({
        personId,
        direction: 'out',
        kind: 'text',
      });
      const help = await chat.append({
        ...base,
        text: '**Commands**\n- `/job <id>`',
      });
      const text =
        '**Private** `j_old`\nState succeeded, priority 0, attempt 1/3, codex\nResult: secret';
      const linked = await chat.append({ ...base, text, requestId: 'r_demo' });
      for (const answer of [
        text,
        '**Running** (1)\n- `123456` Private',
        '**Queue** (1)\n1. `123456` Private',
        '**Private cookie: [redacted]**',
        'Private People roster',
        'Cancelled `123456` Private.',
      ]) {
        const row = await chat.append({ ...base, text: answer });
        await t.store.run(
          'UPDATE web_chat_messages SET required_projects = NULL WHERE id = ?',
          [row.id]
        );
      }
      const before = await chat.readState(personId);
      assert.equal(before.unread, 4);
      await t.services.people.create({ name: 'Ola', roles: ['owner'] });
      await t.services.people.update(personId, {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: [] },
      });
      const history = await chat.list(personId, { limit: 2 });
      assert.deepEqual(history, [help, linked]);
      const state = await chat.readState(personId);
      assert.equal(state.unread, 2);
    });

    it('keeps a thread in order and counts the answers not read', async () => {
      const asked = await t.services.webChat.append({
        personId,
        direction: 'in',
        kind: 'text',
        text: 'hi',
      });
      const approval = await t.services.approvals.create({
        kind: 'deploy',
        summary: 'approve?',
        requestedBy: 'test',
      });
      await t.services.webChat.append({
        personId,
        direction: 'out',
        approvalId: approval.id,
        kind: 'approval',
        text: 'approve?',
        parts: [{ type: 'approval', ref: approval.ref }],
      });

      const all = await t.services.webChat.list(personId);
      assert.deepEqual(
        all.map(message => message.text),
        ['hi', '']
      );
      assert.deepEqual(all[1]?.parts, [
        { type: 'approval', ref: approval.ref },
      ]);

      const after = await t.services.webChat.list(personId, {
        after: asked.id,
      });
      assert.equal(after.length, 1);

      const state = await t.services.webChat.readState(personId);
      assert.deepEqual(state, { readId: 0, unread: 1 });
    });

    it('retains old digests without replaying them or hiding linked replies', async () => {
      const chat = t.services.webChat;
      const message = /** @type {const} */ ({
        personId,
        direction: 'out',
        kind: 'text',
        text: 'critical · Private project · failed',
      });
      const digest = await chat.append(message);
      await chat.append({
        ...message,
        kind: 'notice',
        text: 'info · Truncated ·',
      });
      const reply = await chat.append({ ...message, requestId: 'r_demo' });
      await makeLegacy();
      const thread = await chat.list(personId, { view: 'conversation' });
      assert.deepEqual(thread, [reply]);
      const notices = await chat.list(personId, { view: 'notifications' });
      assert.deepEqual(notices, []);
      const read = await chat.readState(personId);
      assert.equal(read.unread, 1);
      const stored = await t.store.get(
        'SELECT text FROM web_chat_messages WHERE id = ?',
        [digest.id]
      );
      assert.equal(stored?.text, digest.text);
    });

    it('withholds legacy job answers from restricted readers but keeps other replies', async () => {
      const chat = t.services.webChat;
      const base = /** @type {const} */ ({
        personId,
        direction: 'out',
        kind: 'text',
      });
      const help = await chat.append({
        ...base,
        text: '**Commands**\n- `/job <id>`',
      });
      const text =
        '**Private** `j_old`\nState succeeded, priority 0, attempt 1/3, codex\nResult: secret';
      const linked = await chat.append({ ...base, text, requestId: 'r_demo' });
      for (const answer of [
        text,
        '**Running** (1)\n- `123456` Private',
        '**Queue** (1)\n1. `123456` Private',
        'Cancelled `123456` Private.',
      ]) {
        await chat.append({ ...base, text: answer });
      }
      const before = await chat.readState(personId);
      // Untagged job answers carry no capability, so even owners no longer
      // see them: only the help reply and the linked reply remain.
      assert.equal(before.unread, 2);
      await t.services.people.create({ name: 'Ola', roles: ['owner'] });
      await t.services.people.update(personId, {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: [] },
      });
      const history = await chat.list(personId, { limit: 2 });
      assert.deepEqual(history, [help, linked]);
      const state = await chat.readState(personId);
      assert.equal(state.unread, 2);
    });

    it('attaches an upload to one message only, in one transaction', async () => {
      const upload = await addUpload('/tmp/a.png');
      const posted = await t.services.webChat.post({
        personId,
        text: 'look',
        uploadIds: [upload.id],
      });
      assert.equal(posted.message.parts[0]?.type, 'image');
      const pending = await t.services.webChat.pendingUploads(personId);
      assert.equal(pending, 0);

      await assert.rejects(
        t.services.webChat.post({
          personId,
          text: 'again',
          uploadIds: [upload.id],
        }),
        { code: 'E_INVALID' }
      );
      const thread = await t.services.webChat.list(personId);
      assert.equal(thread.length, 1, 'the refused message was not kept');
    });

    it('prunes unsent uploads and old messages, and goes with the person', async () => {
      await addUpload('/tmp/pending.png');
      await t.services.webChat.append({
        personId,
        direction: 'in',
        kind: 'text',
        text: 'old',
      });

      const later = Date.now() + 1000;
      const paths = await t.services.webChat.prune({
        before: later,
        pendingBefore: later,
      });
      assert.deepEqual(paths, ['/tmp/pending.png']);
      const left = await t.services.webChat.list(personId);
      assert.deepEqual(left, []);

      await addUpload('/tmp/kept.png');
      await t.services.people.create({ name: 'Ola', roles: ['owner'] });
      await t.services.people.remove(personId);
      const known = await t.services.webChat.uploadPaths();
      assert.equal(known.size, 0);
    });

    it('turns an approval notice into an approval part', async () => {
      const events = createEventBus();
      /** @type {any[]} */
      const heard = [];
      events.on('webchat.message', event => heard.push(event.data));
      const platform = createPlatform(
        /** @type {any} */ ({ webChat: t.services.webChat, events })
      );

      await platform.start();
      const approval = await t.services.approvals.create({
        kind: 'deploy',
        summary: 'approve?',
        requestedBy: 'test',
      });
      await platform.sendDm({
        approvalId: approval.id,
        to: personId,
        text: 'Approval needed',
        kind: 'approval',
        ref: approval.ref,
      });

      const [message] = await t.services.webChat.list(personId);
      assert.equal(message?.kind, 'approval');
      assert.deepEqual(message?.parts, [
        { type: 'approval', ref: approval.ref },
      ]);
      assert.deepEqual(heard, [{ personId, messageId: message?.id }]);
    });

    it('names a new conversation after its first message and reuses an unused one', async () => {
      const { webChat } = t.services;
      await webChat.post({ personId, text: 'Hello', uploadIds: [] });
      const first = await webChat.changeConversation(personId, {
        action: 'create',
      });
      const again = await webChat.changeConversation(personId, {
        action: 'create',
      });
      assert.equal(again.id, first.id);
      const long = `Plan the\n release ${'x'.repeat(80)}`;
      for (const text of [long, 'Second']) {
        await webChat.post({
          personId,
          text,
          uploadIds: [],
          conversationId: first.id,
        });
      }
      t.clock.advance(1);
      const newest = await webChat.changeConversation(personId, {
        action: 'create',
      });
      const chats = await webChat.conversations(personId);
      assert.deepEqual(
        chats.map(chat => chat.id),
        [newest.id, first.id, 'main']
      );
      assert.match(chats[1]?.title ?? '', /^Plan the release x+…$/);
      assert.equal(chats[1]?.title.length, 60);
    });

    it('refuses more conversations than a person may keep', async () => {
      const { webChat } = t.services;
      for (let count = 1; count < MAX_CONVERSATIONS; count += 1) {
        await webChat.changeConversation(personId, {
          action: 'create',
          title: `Chat ${count}`,
        });
      }
      await assert.rejects(
        webChat.changeConversation(personId, {
          action: 'create',
          title: 'One more',
        }),
        { code: 'E_CONFLICT' }
      );
      const chats = await webChat.conversations(personId);
      assert.equal(chats.length, MAX_CONVERSATIONS);
    });

    it('shows what answers no message in a conversation that still exists', async () => {
      const { webChat } = t.services;
      const { id } = await webChat.changeConversation(personId, {
        action: 'create',
        title: 'Work',
      });
      await webChat.changeConversation(personId, {
        action: 'delete',
        conversationId: 'main',
      });
      for (const requestId of [undefined, 'r_from_the_requests_page']) {
        await webChat.append({
          personId,
          direction: 'out',
          kind: 'text',
          text: 'The release is out.',
          requestId,
        });
      }
      const shown = await webChat.list(personId, { conversationId: id });
      assert.equal(shown.length, 2);
      const state = await webChat.readState(personId, 'conversation', id);
      assert.deepEqual(state.counts, { [id]: 2 });
    });

    it('keeps a late answer in its conversation after the retention', async () => {
      const { webChat, requests } = t.services;
      /** @type {{id:string,requestId:string}[]} */
      const asked = [];
      for (const title of ['Kept', 'Deleted', 'Closed']) {
        const { id } = await webChat.changeConversation(personId, {
          action: 'create',
          title,
        });
        const { message } = await webChat.post({
          personId,
          text: `Question for ${title}`,
          uploadIds: [],
          conversationId: id,
        });
        const request = await requests.post({
          title,
          text: title,
          source: 'chat',
          channelId: 'web',
          personId,
          fromLabel: 'Max',
        });
        await webChat.linkRequest(personId, message.id, request.id);
        asked.push({ id, requestId: request.id });
      }
      const [kept, deleted, closed] = asked;
      assert.ok(kept && deleted && closed);
      await requests.close(closed.requestId, { by: 'test' });
      t.clock.advance(1000);
      const before = t.clock.now();
      t.clock.advance(1000);
      await webChat.prune({ before, pendingBefore: before });
      const stored = await t.store.all('SELECT text FROM web_chat_messages');
      assert.deepEqual(
        stored.map(row => row.text),
        ['', '']
      );
      const history = await webChat.list(personId);
      assert.deepEqual(history, []);
      await webChat.changeConversation(personId, {
        action: 'delete',
        conversationId: deleted.id,
      });
      for (const { requestId } of [kept, deleted]) {
        await webChat.append({
          personId,
          direction: 'out',
          kind: 'text',
          text: 'Late',
          requestId,
        });
      }
      const state = await webChat.readState(personId, 'conversation', kept.id);
      assert.deepEqual(state.counts, { [kept.id]: 1 });
    });

    it('never quotes an answer about a project in a follow-up', async () => {
      const { webChat, requests } = t.services;
      const project = await createProject(t.services, 'secret');
      const request = await requests.post({
        title: 'Status',
        text: 'Status',
        source: 'chat',
        channelId: 'web',
        personId,
        fromLabel: 'Max',
      });
      const answer = await webChat.append({
        personId,
        direction: 'out',
        kind: 'text',
        text: 'The secret project failed.',
        requestId: request.id,
      });
      const { message } = await webChat.post({
        personId,
        text: 'Why?',
        uploadIds: [],
      });
      const open = await webChat.chatContext(personId, String(message.id));
      assert.equal(open?.text, 'The secret project failed.');
      // Before messages named their project only the reply did.
      await requests.reply(request.id, 'The secret project failed.', {
        by: 'orchestrator',
      });
      for (const platformMessageId of [null, String(answer.id)]) {
        await t.store.run(
          'UPDATE replies SET project_id = ?, platform_message_id = ? WHERE request_id = ?',
          [project.id, platformMessageId, request.id]
        );
        const scoped = await webChat.chatContext(personId, String(message.id));
        assert.equal(scoped, null);
      }
    });

    it('clears an answer that was being delivered', async () => {
      const { webChat, withNotificationLock } = t.services;
      await webChat.changeConversation(personId, {
        action: 'rename',
        conversationId: 'main',
        title: 'Questions',
      });
      const { message } = await webChat.post({
        personId,
        text: 'How far?',
        uploadIds: [],
      });
      /** @type {Promise<unknown>} */
      let clearing = Promise.resolve();
      const outside = AsyncLocalStorage.snapshot();
      await withNotificationLock(personId, null, async () => {
        await webChat.append({
          personId,
          direction: 'out',
          kind: 'text',
          text: 'Halfway',
          sourceMessageId: String(message.id),
        });
        clearing = outside(() =>
          webChat.changeConversation(personId, {
            action: 'clear',
            conversationId: 'main',
          })
        );
        await Promise.race([clearing, setTimeout(200)]);
      });
      await clearing;
      const left = await webChat.list(personId);
      assert.deepEqual(left, []);
    });

    it('forgets old conversations without messages, keeping new ones', async () => {
      const { webChat } = t.services;
      const make = async (/** @type {string} */ title) => {
        const made = await webChat.changeConversation(personId, {
          action: 'create',
          title,
        });
        return made.id;
      };
      const empty = await make('Old and empty');
      const used = await make('Old and used');
      t.clock.advance(10_000);
      const before = t.clock.now();
      t.clock.advance(1);
      await webChat.post({
        personId,
        text: 'hi',
        uploadIds: [],
        conversationId: used,
      });
      const fresh = await make('New');
      await webChat.prune({ before, pendingBefore: before });
      const chats = await webChat.conversations(personId);
      const ids = chats.map(chat => chat.id);
      assert.ok(!ids.includes(empty));
      assert.deepEqual(ids, [fresh, used, 'main']);
    });
  });
}
