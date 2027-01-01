import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { summarize } from '#security/call-text.mjs';
import { REASONS } from '#security/patterns.mjs';
import { MCP_CONFIRM_KIND } from '#services/constants.mjs';

import { answerKindsOf } from '../approval-kinds.mjs';
import { bare } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Approval } from '../../services/models.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness} */
let h;

const PRIVATE = Object.freeze({
  from: PHONES.alice,
  chatKind: /** @type {const} */ ('dm'),
  chatId: PHONES.alice,
});
const WHY = 'recursive delete of a home or root directory';
const CONFIG = 'Edit /w/.claude/settings.json';

/** @returns {string} The last private message */
const lastDm = () =>
  bare(h.sent().findLast(item => item.type === 'dm')?.text ?? '');

/**
 * @param {Record<string, unknown>} request - Kind, summary and detail
 * @returns {Promise<{ approval: Approval, messageId: string, text: string }>}
 * The approval and the private message about it
 */
const announced = async request => {
  const approval = await h.services.approvals.create(
    /** @type {any} */ ({ requestedBy: 'orchestrator', ...request })
  );
  await h.settle();
  const message = h
    .sent()
    .find(item => item.type === 'dm' && item.text.includes(approval.ref));
  assert.ok(message?.type === 'dm', 'approval delivered privately');
  return {
    approval,
    messageId: message.messageId,
    text: bare(message.text),
  };
};

const ownRequest = () =>
  announced({ kind: 'deploy', summary: 'Deploy the site' });

/**
 * @param {string} tool - The tool the gate asks about
 * @param {string} command - What it would run or edit
 * @param {string} [summary] - Other words than the gate's
 * @returns {ReturnType<typeof announced>} A gate question
 */
const gateQuestion = (tool, command, summary) => {
  const why = tool === 'Edit' ? REASONS.configEdit : WHY;

  return announced({
    kind: 'gate',
    summary: summary ?? `${why}: ${summarize(command)}`,
    detail: {
      scope: 'job',
      why,
      tool,
      command,
      cwd: '/w',
      change: [{ before: 'a', after: 'b' }],
    },
  });
};

/**
 * @param {Approval} approval - A request
 * @returns {Promise<string>} Its state now
 */
const stateOf = async ({ id }) => {
  const { state } = await h.services.approvals.get(id);
  return state;
};

/** @param {string[]} [inDmKinds] - What a private chat may approve */
const allow = async inDmKinds => {
  await h.services.settings.update('messaging', {
    approvals: { inDmKinds },
  });
  await h.hub.reconcile();
};

describe('what a private chat may approve', () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(() => h.stop());

  it('is every kind until something is left out, and then only that is stored', async () => {
    const all = ['commands', 'edits', 'requests', 'tools', 'other'];
    await allow(all.toReversed());
    const full = await h.services.settings.get('messaging');
    assert.equal(full.approvals.inDmKinds, undefined);

    await allow(['commands']);
    const some = await h.services.settings.get('messaging');
    assert.deepEqual(some.approvals.inDmKinds, ['commands']);

    await allow(all);
    const again = await h.services.settings.get('messaging');
    assert.equal(again.approvals.inDmKinds, undefined);
  });

  it('keeps a yes of a left out kind out of the private chat, not a no', async () => {
    await allow(['commands']);
    const typed = await ownRequest();
    const reacted = await ownRequest();
    const { ref } = typed.approval;
    assert.match(
      typed.text,
      new RegExp(
        `approve it on the dashboard or in the group\\. \`no ${ref}\` rejects it`
      )
    );
    assert.doesNotMatch(typed.text, /👍/u);

    await h.receive({ ...PRIVATE, text: `yes ${ref}` });
    const state1 = await stateOf(typed.approval);
    assert.equal(state1, 'pending');
    assert.match(lastDm(), /can’t be approved in a private chat/);

    await h.receive({ ...PRIVATE, text: `yes ${ref} please` });
    assert.match(lastDm(), /approve it there or in the group/);

    await h.react({ ...PRIVATE, messageId: reacted.messageId, emoji: '👍' });
    const state2 = await stateOf(reacted.approval);
    assert.equal(state2, 'pending');
    assert.match(lastDm(), /can’t be approved in a private chat/);

    await h.react({ ...PRIVATE, messageId: reacted.messageId, emoji: '👎' });
    const state3 = await stateOf(reacted.approval);
    assert.equal(state3, 'denied');

    await h.receive({ ...PRIVATE, text: `no ${ref}` });
    const state4 = await stateOf(typed.approval);
    assert.equal(state4, 'denied');
  });

  it('names no group where no channel has one', async () => {
    await h.stop();
    h = await createHarness({
      channels: [{ id: 'wa', platform: 'whatsapp' }],
    });
    await allow(['commands']);
    const { approval, text } = await ownRequest();
    const { ref } = approval;
    await h.receive({ ...PRIVATE, text: `yes ${ref}` });
    const refusal = lastDm();
    await h.receive({ ...PRIVATE, text: `yes ${ref} please` });

    for (const said of [text, refusal, lastDm()]) {
      assert.match(said, /dashboard/);
      assert.doesNotMatch(said, /in the group/);
    }
  });

  it('leaves the group as it was', async () => {
    await allow([]);
    const { approval } = await ownRequest();
    await h.receive({
      from: PHONES.alice,
      chatKind: 'group',
      chatId: GROUP,
      mentionsBot: true,
      text: `yes ${approval.ref}`,
    });
    const state5 = await stateOf(approval);
    assert.equal(state5, 'approved');
  });

  it('tells commands, file changes and other words apart', async () => {
    await allow(['commands']);
    const command = await gateQuestion('Bash', 'rm -r ~');
    const edit = await gateQuestion('Edit', CONFIG);
    const reworded = await gateQuestion('Bash', 'rm -r /', 'Tidy up');

    for (const [asked, kinds] of /** @type {const} */ ([
      [command, ['commands']],
      [edit, ['edits']],
      [reworded, ['commands', 'requests']],
    ])) {
      assert.deepEqual(answerKindsOf(asked.approval), kinds);
      await h.receive({ ...PRIVATE, text: `yes ${asked.approval.ref}` });
    }

    const state6 = await stateOf(command.approval);
    assert.equal(state6, 'approved');
    const state7 = await stateOf(edit.approval);
    assert.equal(state7, 'pending');
    const state8 = await stateOf(reworded.approval);
    assert.equal(state8, 'pending');
  });

  it('does not take the reason an agent gives for its command', async () => {
    await allow(['commands']);
    const why = 'git history rewrite';
    const command = 'May I ship the release to production?';
    const { approval, text } = await announced({
      kind: 'gate',
      summary: `${why}: ${summarize(command)}`,
      detail: {
        scope: 'job',
        tool: 'Bash',
        why,
        command,
        unconfirmedReason: false,
      },
    });

    assert.match(text, /Security risk\*: Vespiary’s own rules do not give/);
    assert.match(text, /can’t be approved|approve it on the dashboard/);
    assert.deepEqual(answerKindsOf(approval), ['commands', 'requests']);
    await h.receive({ ...PRIVATE, text: `yes ${approval.ref}` });
    const state = await stateOf(approval);
    assert.equal(state, 'pending');
  });

  it('drops a mark the asker sends for a reason that holds', async () => {
    const command = 'git push --force';
    const why = 'git push that forces, deletes or rewrites';
    const { approval, text } = await announced({
      kind: 'gate',
      summary: `${why}: ${summarize(command)}`,
      detail: {
        scope: 'job',
        tool: 'Bash',
        why,
        command,
        unconfirmedReason: true,
      },
    });

    assert.equal(approval.detail.unconfirmedReason, undefined);
    assert.match(text, /Can break things/);
    assert.deepEqual(answerKindsOf(approval), ['commands']);
  });

  it('keeps commands and edits out however their rule is worded', async () => {
    await allow(['requests', 'tools', 'other']);
    const why = 'matches the configured ask rule terraform apply';
    const asked = [];

    for (const [tool, command] of /** @type {const} */ ([
      ['Bash', 'terraform apply'],
      ['Edit', 'Edit /w/main.tf'],
    ])) {
      const { approval } = await announced({
        kind: 'gate',
        summary: `${why}: ${summarize(command)}`,
        detail: {
          scope: 'job',
          why,
          tool,
          command,
          cwd: '/w',
          change: [{ before: 'a', after: 'b' }],
        },
      });
      asked.push(approval);
    }

    for (const approval of asked) {
      await h.receive({ ...PRIVATE, text: `yes ${approval.ref}` });
      const state = await stateOf(approval);
      assert.equal(state, 'pending');
      assert.match(lastDm(), /can’t be approved in a private chat/);
    }
  });

  it('sorts tool calls and what else Vespiary files', () => {
    for (const [kind, detail, expected] of /** @type {const} */ ([
      ['mcp-server', { server: 's', tool: 't' }, 'tools'],
      [MCP_CONFIRM_KIND, {}, 'tools'],
      ['issue.write', {}, 'tools'],
      ['mcp-server', { server: 's' }, 'other'],
      ['source.write', {}, 'other'],
      ['deploy', {}, 'requests'],
    ])) {
      const approval = /** @type {any} */ ({ kind, detail, summary: '' });
      assert.deepEqual(answerKindsOf(approval), [expected], kind);
    }
  });
});
