import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { summarize } from '#security/call-text.mjs';
import { REASONS } from '#security/patterns.mjs';
import { notifications } from '#services/notifications.mjs';

import {
  APPROVAL_MESSAGES_NAMESPACE,
  OUTBOX_NAMESPACE,
} from '../constants.mjs';
import { cleanupHarness, dms, groups } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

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
    assert.match(announcement.text, /\u{1F44D} approve/u);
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
      kind: 'gate',
      summary: `${REASONS.ghApiDelete}: ${summarize(command)}`,
      detail: { why: REASONS.ghApiDelete, command },
      requestedBy: 'orchestrator',
    });
    await h.settle();
    const [announcement] = dms(h);
    assert.ok(announcement);
    const line =
      announcement.text.split('\n').find(item => item.startsWith('Command:')) ??
      '';
    assert.match(
      line,
      /^Command: `echo \u02CBid\u02CB && x+` … \(cut, \d+ more characters\)$/u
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
