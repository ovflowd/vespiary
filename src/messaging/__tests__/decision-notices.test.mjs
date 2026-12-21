import assert from 'node:assert/strict';
import { it } from 'node:test';

import { notifications } from '#services/notifications.mjs';

import { createHarness, PHONES } from './fixtures/harness.mjs';

it('delivers decisions through the bell and configured approval channels with a private reminder', async () => {
  const h = await createHarness();
  try {
    await h.services.settings.update('instance', {
      publicUrl: 'https://hive.example',
    });
    const approval = await h.services.approvals.createDecision(
      {
        title: 'Private release choice',
        context: 'Details from the work item.',
        options: [
          { label: 'Release', consequence: 'Return the go-ahead.' },
          { label: 'Defer', consequence: 'Wait.' },
        ],
      },
      { by: 'token:orchestrator' }
    );
    await h.settle();
    // Chat group membership cannot establish approval rights: a decision
    // reaches approvers privately and never names itself in a group.
    assert.ok(
      h
        .sent()
        .every(
          message =>
            message.type !== 'group' ||
            !message.text.includes(approval.ref) ||
            !message.text.includes('Private release choice')
        )
    );
    const first = h
      .sent()
      .find(
        message => message.type === 'dm' && message.text.includes(approval.ref)
      );
    assert.equal(first?.type, 'dm');
    assert.equal(first.to, PHONES.alice);
    assert.ok(
      first.text.includes(`https://hive.example/approvals/${approval.ref}`)
    );
    const alice = await h.services.people.get('Alice');
    const page = await notifications(
      h.services,
      {
        projectIds: null,
        owner: alice.id,
        admin: true,
        recipientId: alice.id,
      },
      h.clock.now(),
      { limit: 100, cursor: 0 }
    );
    assert.ok(page.items.some(item => item.ref === approval.ref));
    h.clock.advance(3600_000);
    await h.services.approvals.expireDue();
    await h.settle();
    assert.ok(
      h
        .sent()
        .some(
          message =>
            message.type === 'dm' &&
            message.to === PHONES.alice &&
            message.text.includes('Decision overdue')
        )
    );
    assert.ok(
      h
        .sent()
        .every(message => message.type !== 'dm' || message.to !== PHONES.bob)
    );
  } finally {
    await h.stop();
  }
});

it('sends each approver one message per decision reminder', async () => {
  const h = await createHarness();
  try {
    await h.services.approvals.createDecision(
      {
        title: 'Release choice',
        context: 'Details from the work item.',
        options: [
          { label: 'Release', consequence: 'Return the go-ahead.' },
          { label: 'Defer', consequence: 'Wait.' },
        ],
        expires_in: 7200,
      },
      { by: 'token:orchestrator' }
    );
    await h.settle();
    const overdue = () =>
      h
        .sent()
        .filter(
          message =>
            message.type === 'dm' &&
            message.to === PHONES.alice &&
            message.text.includes('Decision overdue')
        );
    assert.equal(overdue().length, 0);
    h.clock.advance(3600_000);
    await h.services.approvals.expireDue();
    await h.settle();
    assert.equal(overdue().length, 1);
  } finally {
    await h.stop();
  }
});
