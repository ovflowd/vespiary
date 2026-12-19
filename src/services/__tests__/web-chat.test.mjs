import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createEventBus } from '#core/events.mjs';
import { createPlatform } from '#messaging/platforms/web.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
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
      assert.equal(before.unread, 6);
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
  });
}
