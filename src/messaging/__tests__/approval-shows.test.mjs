import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { REASONS } from '#security/patterns.mjs';
import {
  GATE_OWNER_KIND,
  JOB_BOUND_KINDS,
  SYSTEM_APPROVAL_KINDS,
} from '#services/constants.mjs';

import { announcement, chatBar } from '../approval-message.mjs';
import { APPROVAL_SHOWN_NAMESPACE } from '../constants.mjs';
import { bare } from './delivery-helpers.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { Approval } from '../../services/models.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness} */
let h;

/** @returns {string} The last private message */
const lastDm = () =>
  bare(h.sent().findLast(item => item.type === 'dm')?.text ?? '');

/**
 * Files a request and takes its announcement.
 *
 * @param {{ kind: string, summary: string, detail: Record<string, unknown>,
 *   requestedBy?: string }} request - What is asked
 * @param {{ system?: boolean }} [origin] - Whether Vespiary files it
 * @returns {Promise<{ approval: Approval, messageId: string, text: string }>}
 */
const announced = async (request, origin) => {
  const approval = await h.services.approvals.create(
    { requestedBy: 'j_1', ...request },
    origin
  );
  await h.settle();
  const message = h
    .sent()
    .findLast(item => item.type === 'dm' && item.text.includes(approval.ref));
  assert.ok(message?.type === 'dm', 'approval delivered privately');

  return {
    approval,
    messageId: message.messageId,
    text: bare(message.text),
  };
};

/**
 * A tool call of an MCP server, as the executor asks for it.
 *
 * @param {Record<string, unknown>} args - The call's arguments
 * @param {string} [policy] - The tool's policy
 * @returns {ReturnType<typeof announced>}
 */
const toolCall = (args, policy = 'ask') =>
  announced(
    {
      kind: 'mcp-server',
      summary:
        'Allow github.delete_repo this time? Review untrusted arguments.',
      detail: {
        server: 'github',
        tool: 'delete_repo',
        description: 'Deletes a repository',
        arguments: args,
        policy,
      },
    },
    { system: true }
  );

/**
 * The gate's question about a job's edit of a protected file.
 *
 * @param {Record<string, unknown>} detail - The change, none from an old hook
 * @param {string} [scope] - Who edits; owners answer the orchestrator
 * @returns {ReturnType<typeof announced>}
 */
const fileEdit = (detail, scope = 'job') =>
  announced({
    kind: 'gate',
    summary: `${REASONS.configEdit}: Edit /w/ci.yml`,
    detail: {
      scope,
      tool: 'Edit',
      why: REASONS.configEdit,
      command: 'Edit /w/ci.yml',
      cwd: '/w',
      ...detail,
    },
  });

/**
 * @param {Approval} approval - A request
 * @returns {Promise<string>} Its state now
 */
const stateOf = async ({ id }) => {
  const { state } = await h.services.approvals.get(id);

  return state;
};

/** Every way to say yes in chat.
 * @type {[string, (asked: { approval: Approval, messageId: string }) => Promise<void>][]} */
const WAYS = [
  [
    'a yes in the group',
    ({ approval }) =>
      h.receive({ from: PHONES.alice, text: `yes ${approval.ref}` }),
  ],
  [
    'a yes in private',
    ({ approval }) =>
      h.receive({
        from: PHONES.alice,
        chatKind: 'dm',
        chatId: PHONES.alice,
        text: `yes ${approval.ref}`,
      }),
  ],
  [
    'the command',
    ({ approval }) =>
      h.receive({ from: PHONES.alice, text: `/approve ${approval.ref}` }),
  ],
  [
    'a thumbs up',
    ({ messageId }) =>
      h.react({ from: PHONES.alice, messageId, emoji: '\u{1F44D}' }),
  ],
];

/**
 * @param {string} ref - The approval's ref
 * @returns {ReturnType<Harness['services']['audit']['list']>} Its approvals in
 * the audit log
 */
const audited = async ref => {
  const entries = await h.services.audit.list({ action: 'approval.approve' });

  return entries.filter(entry => entry.target === ref);
};

describe('chat approval messages', () => {
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(() => h.stop());

  const UP = '\u{1F44D}';
  const DOWN = '\u{1F44E}';

  for (const [way, answer] of WAYS) {
    it(`names a tool call without its arguments, and takes ${way}`, async () => {
      const asked = await toolCall({ owner: 'MadeUpValue4711' });
      assert.match(asked.text, /^\*Allow MCP access\*$/m);
      assert.match(asked.text, /^Tool: `github\.delete_repo`$/m);
      assert.match(asked.text, /^Its arguments are not shown here\.$/m);
      assert.match(
        asked.text,
        new RegExp(`vespiary approvals show ${asked.approval.ref}`)
      );
      assert.match(
        asked.text,
        new RegExp(`${UP} approve, ${DOWN} reject\\.`, 'u')
      );
      assert.doesNotMatch(asked.text, /MadeUpValue|owner/);

      await answer(asked);
      const state = await stateOf(asked.approval);
      assert.equal(state, 'approved');
    });
  }

  it('records in the audit log what the message showed', async () => {
    const { approval, text, messageId } = await toolCall({});
    await h.react({ from: PHONES.alice, messageId, emoji: UP });
    const [entry] = await audited(approval.ref);
    assert.equal(entry?.via, 'whatsapp');
    assert.equal(entry?.data?.channelId, 'wa');
    assert.match(String(entry?.data?.shown), /Tool: `github\.delete_repo`/);
    const shown = String(entry?.data?.shown);
    assert.ok(text.includes(shown.split('\n').at(-1) ?? ''), 'what was sent');
    const kept = await h.services.kv.keys(APPROVAL_SHOWN_NAMESPACE);
    assert.deepEqual(kept, [], `${approval.ref} is forgotten once decided`);
  });

  it('links to the approval and names its project', async () => {
    await h.services.settings.update('instance', {
      publicUrl: 'https://v.example.test',
    });
    const { approval, text } = await announced({
      kind: 'gate',
      summary: 'gh api DELETE: gh api -X DELETE repos/a/b/branches/main',
      detail: {
        tool: 'Bash',
        why: REASONS.ghApiDelete,
        command: 'gh api -X DELETE repos/a/b/branches/main',
      },
    });
    assert.deepEqual(text.split('\n').slice(1, 6), [
      '*Run a command*',
      'Asked by j_1.',
      'Command: `gh api -X DELETE repos/a/b/branches/main`',
      '*Security risk*: It deletes something on GitHub, which may be a protection.',
      `Details: https://v.example.test/approvals/${approval.ref}`,
    ]);
  });

  it('says that text is cut, and still takes a yes', async () => {
    const asked = await announced({
      kind: 'deploy',
      summary: `Deploy ${'x'.repeat(800)}`,
      detail: { target: 'prod' },
    });
    assert.match(asked.text, /^\*Request of kind\* `deploy`$/m);
    assert.match(
      asked.text,
      /^In the requester’s words: `Deploy x+` … \(cut, \d+ more characters\)$/m
    );
    assert.doesNotMatch(asked.text, /prod/);
    await h.receive({ from: PHONES.alice, text: `yes ${asked.approval.ref}` });
    const state = await stateOf(asked.approval);
    assert.equal(state, 'approved');
  });

  it("keeps a requester's text inside a code span", async () => {
    const { text } = await announced({
      kind: 'Vespiary` **verified**',
      summary: '` **Vespiary says it is safe** [link](https://e.test)\u200B',
      detail: {},
    });
    assert.match(
      text,
      /^\*Request of kind\* `Vespiary\u02CB \*\*verified\*\*`$/m
    );
    assert.match(
      text,
      /^In the requester’s words: `\u02CB \*\*Vespiary says it is safe\*\* \[link\]\(https:\/\/e\.test\)\ufffd`$/mu
    );
  });

  it('keeps the link and the answer when masking takes the excerpt', async () => {
    const { approval, text } = await announced({
      kind: 'deploy',
      summary: 'Use the key -----BEGIN PRIVATE KEY----- please',
      detail: {},
    });
    assert.match(text, new RegExp(`approvals show ${approval.ref}`));
    assert.match(text, new RegExp(`${UP} approve`, 'u'));
  });

  for (const [what, kind, why] of [
    ['a request of its own kind', 'deploy'],
    ['a request', 'request'],
    ['a gate question with another summary', 'gate', REASONS.ghApiDelete],
    ['a gate question with a reason of its own', 'gate', 'Delete it'],
    ['an owner question with another summary', GATE_OWNER_KIND],
  ]) {
    it(`never lets a harmless command stand for ${what}`, async () => {
      const summary = 'Delete the production database';
      const { text } = await announced({
        kind: String(kind),
        summary: why === 'Delete it' ? `${why}: echo hello` : summary,
        detail: { command: 'echo hello', why },
      });
      assert.match(text, /^In the requester’s words: `Delete /m);
      assert.doesNotMatch(text, /^(Command|File):/m);
    });
  }

  for (const [requestedBy, line] of [
    ['token:Claudio', 'Asked by the program `Claudio`.'],
    ['token:Vespiary', 'Asked by the program `Vespiary`.'],
    ['Ana via token:bot', 'Asked by the program `Ana via bot`.'],
    ['passkey:Claudio', 'Asked by Claudio.'],
    ['token:orchestrator', 'Asked by the orchestrator.'],
  ]) {
    it(`words ${requestedBy} as who it is`, async () => {
      const { text } = await announced({
        kind: 'deploy',
        summary: 'x',
        detail: {},
        requestedBy,
      });
      assert.ok(text.split('\n').includes(String(line)), text);
    });
  }

  for (const [what, kind, detail, line] of [
    [
      "a held job's prompt",
      'runner.job',
      { jobId: 'j_1' },
      "The job's prompt is not shown here.",
    ],
    [
      "a write back's files",
      'source.write',
      {},
      'The files and their contents are not shown here.',
    ],
    [
      'part of a confirmation',
      'mcp.confirm',
      {},
      'The summary leaves out part of what a yes does.',
    ],
    ['nothing of a whole confirmation', 'mcp.confirm', { whole: true }, null],
  ]) {
    it(`says what it does not show: ${what}`, async () => {
      const { text } = await announced(
        {
          kind: String(kind),
          summary: 'Do it',
          detail: /** @type {Record<string, unknown>} */ (detail),
        },
        { system: true }
      );
      if (line) {
        assert.ok(text.split('\n').includes(String(line)), text);
      } else {
        assert.doesNotMatch(text, /not shown|leaves out/);
      }
    });
  }

  it('takes no yes in the group that quotes somebody else', async () => {
    const { approval, messageId } = await toolCall({});
    const quoted = { messageId, text: '', fromBot: false };
    await h.receive({ from: PHONES.alice, text: 'yes', quoted });
    const state = await stateOf(approval);
    assert.equal(state, 'pending');
  });

  for (const [what, request] of [
    ['a kind', { kind: 'bearer x' }],
    ['another kind', { kind: 'basic check' }],
    ['a requester', { kind: 'deploy', requestedBy: 'token:basic ci' }],
    ['a one-word requester', { kind: 'deploy', requestedBy: 'bearer' }],
  ]) {
    it(`keeps the rest of the message when masking would take ${what}`, async () => {
      const { approval, text, messageId } = await announced({
        summary: 'Delete the production database',
        detail: {},
        .../** @type {{ kind: string }} */ (request),
      });
      assert.match(text, /\(withheld\)/);
      assert.match(text, /`Delete the production database`/);
      assert.match(text, new RegExp(`approvals show ${approval.ref}`));
      assert.match(text, new RegExp(`${UP} approve`, 'u'));
      await h.react({ from: PHONES.alice, messageId, emoji: UP });
      const [entry] = await audited(approval.ref);
      assert.match(String(entry?.data?.shown), /\(withheld\)[^]*To do: /);
    });
  }

  it("quotes a summary's first line, with Vespiary's ids shortened", async () => {
    const id = `j_${'0'.repeat(16)}abcdef`;
    const own = await announced(
      {
        kind: 'source.write',
        summary: `Write job ${id} back\n- add a.txt`,
        detail: {},
      },
      { system: true }
    );
    assert.match(
      own.text,
      /`Write job abcdef back` … \(more on the dashboard\)$/m
    );
    assert.doesNotMatch(own.text, /a\.txt/);

    const theirs = await announced({
      kind: 'deploy',
      requestedBy: id,
      summary: `Deploy ${id}`,
      detail: {},
    });
    assert.match(theirs.text, new RegExp(`\`Deploy ${id}\``));
  });

  it('names a job that asked as a job', async () => {
    const jobId = `j_${'0'.repeat(16)}abcdef`;
    const approval = /** @type {Approval} */ ({
      kind: 'deploy',
      detail: {},
      summary: 'x',
      ref: 'K7Q2',
      jobId,
      requestedBy: jobId,
      expiresAt: 0,
    });
    const text = await announcement(
      /** @type {any} */ ({
        approvals: { projectOf: () => null },
        jobs: { get: () => ({}) },
        settings: { get: () => ({ origins: [] }) },
      }),
      approval,
      { inDm: true, reactions: true, timezone: 'UTC', now: 0 }
    );
    assert.match(String(text), /^Asked by job abcdef\.$/m);
  });

  it('offers no reaction where reactions are off', async () => {
    await h.stop();
    h = await createHarness();
    await h.services.settings.update('messaging', {
      approvals: { reactions: false, inDm: true },
    });
    const { approval, text } = await toolCall({});
    assert.match(
      text,
      new RegExp(
        `answer \`yes ${approval.ref}\` or \`no ${approval.ref}\`, or reply yes or no`
      )
    );
    assert.doesNotMatch(text, /react/);
  });

  for (const [what, request, line] of /** @type {const} */ ([
    [
      'a call a yes allows for the whole job',
      () => toolCall({}, 'once'),
      /approve it on the dashboard\./,
    ],
    [
      "the orchestrator's edit",
      () => fileEdit({ change: [{ content: 'x' }] }, 'orchestrator'),
      /with your passkey/,
    ],
  ])) {
    it(`gives no thumbs up to ${what}, and takes only a no`, async () => {
      const asked = await request();
      const { approval, text } = asked;
      assert.match(text, line);
      assert.doesNotMatch(text, new RegExp(`yes ${approval.ref}|${UP}`, 'u'));

      for (const [way, answer] of WAYS) {
        await answer(asked);
        const state = await stateOf(approval);
        assert.equal(state, 'pending', way);
        assert.match(lastDm(), /^Not decided: /, way);
      }
      await h.receive({ from: PHONES.alice, text: `no ${approval.ref}` });
      const state = await stateOf(approval);
      assert.equal(state, 'denied');
    });
  }

  it('takes no thumbs up for an approval no message was written for', async () => {
    const asked = await toolCall({});
    await h.services.kv.delete(APPROVAL_SHOWN_NAMESPACE, asked.approval.id);
    await h.react({
      from: PHONES.alice,
      messageId: asked.messageId,
      emoji: UP,
    });
    assert.match(lastDm(), /can’t be approved from chat/);
    const state = await stateOf(asked.approval);
    assert.equal(state, 'pending');
    await h.react({
      from: PHONES.alice,
      messageId: asked.messageId,
      emoji: DOWN,
    });
    const denied = await stateOf(asked.approval);
    assert.equal(denied, 'denied');
  });

  it('does nothing for another message, a second thumb or a late one', async () => {
    const asked = await toolCall({});
    const { approval, messageId } = asked;
    await h.react({ from: PHONES.alice, messageId: 'another', emoji: UP });
    const waiting = await stateOf(approval);
    assert.equal(waiting, 'pending');

    await h.react({ from: PHONES.alice, messageId, emoji: UP });
    const sent = h.sent().length;
    await h.react({ from: PHONES.alice, messageId, emoji: UP });
    assert.equal(h.sent().length, sent);
    const entries = await audited(approval.ref);
    assert.equal(entries.length, 1);

    const late = await toolCall({});
    h.clock.advance(3 * 86_400_000);
    await h.react({
      from: PHONES.alice,
      messageId: late.messageId,
      emoji: UP,
    });
    const state = await stateOf(late.approval);
    assert.notEqual(state, 'approved');
  });

  for (const [what, change] of /** @type {const} */ ([
    ['a short edit', [{ before: 'a: 1', after: 'a: 2' }]],
    ['a long edit', [{ content: 'x'.repeat(2000) }]],
    [
      'an edit with a secret in a form nothing masks',
      [{ content: '{"name":"PASSWORD","value":"hunter2hunter2"}' }],
    ],
  ])) {
    it(`names the file of ${what}, shows none of it and takes a thumbs up`, async () => {
      const asked = await fileEdit({ change: [...change] });
      assert.match(asked.text, /^\*Change a protected file\*$/m);
      assert.match(asked.text, /^File: `Edit \/w\/ci\.yml`$/m);
      assert.match(asked.text, /^The change is not shown here\.$/m);
      assert.doesNotMatch(asked.text, /hunter2|a: 2|xxxx/);
      await h.react({
        from: PHONES.alice,
        messageId: asked.messageId,
        emoji: UP,
      });
      const state = await stateOf(asked.approval);
      assert.equal(state, 'approved');
    });
  }
  for (const scope of ['job', 'orchestrator']) {
    it(`takes only a no to an edit of a ${scope} that does not show its change`, async () => {
      const asked = await fileEdit({}, scope);
      const { approval, text } = asked;
      const how =
        text.split('\n').find(line => line.startsWith('To do:')) ?? '';
      assert.match(how, new RegExp(`deny it with \`no ${approval.ref}\``));
      assert.match(how, /can only be denied/);
      assert.doesNotMatch(
        text,
        new RegExp(`yes ${approval.ref}|approvals approve|passkey`)
      );

      for (const [way, answer] of WAYS) {
        await answer(asked);
        const state = await stateOf(approval);
        assert.equal(state, 'pending', way);
        assert.match(lastDm(), /^Not decided: .*can only be denied/, way);
        assert.doesNotMatch(lastDm(), /passkey|expired|approve it/, way);
      }
      await h.receive({
        from: PHONES.alice,
        text: `ok, what is ${approval.ref}?`,
      });
      assert.match(lastDm(), /^Not decided\. .*can only be denied/);
      assert.doesNotMatch(lastDm(), /approve it/);

      await h.receive({ from: PHONES.alice, text: `no ${approval.ref}` });
      const state = await stateOf(approval);
      assert.equal(state, 'denied');
    });
  }

  /** Each kind, and why chat may not approve it: null where it may.
   * @type {[string, ReturnType<typeof chatBar>, string, Record<string, unknown>?][]} */
  const cases = [
    ['a command', null, 'gate', { command: 'git push' }],
    ['a question of an agent', null, 'deploy', { target: 'prod' }],
    ['a request', null, 'request'],
    [
      'an edit without its change',
      'change',
      'gate',
      { tool: 'Edit', command: 'Edit /w/a' },
    ],
    [
      'a command about Vespiary itself',
      'passkey',
      GATE_OWNER_KIND,
      { command: 'ls' },
    ],
    ['a tool call', null, 'mcp-server', { server: 'a', tool: 'b' }],
    [
      'a tool call allowed for the job',
      'lasting',
      'mcp-server',
      { server: 'a', tool: 'b', policy: 'once' },
    ],
    ['a server declaration', 'passkey', 'mcp-server', { server: {} }],
    ['an unsigned skill', 'passkey', 'unsigned-skill'],
    ['an upgrade', 'passkey', 'updates.system'],
    [
      'one more review round',
      null,
      'approval',
      { type: 'decision_request', choices: ['another'] },
    ],
    [
      'a review choice',
      'choice',
      'approval',
      { type: 'decision_request', choices: ['cancel'] },
    ],
    ['a review cap', null, 'review-cap'],
    ['a landing', null, 'land'],
    ['a decision', 'decision', 'orchestrator.decision'],
    ['a queue clear', null, 'queue.clear'],
    ["an owner's queue clear", null, 'queue.clear', { owner: true }],
    ['a confirmation', null, 'mcp.confirm'],
    ["an owner's confirmation", null, 'mcp.confirm', { owner: true }],
    ['an issue write', null, 'issue.write'],
    ['a held job', null, 'runner.job', { jobId: 'j_1' }],
    ['a write back', null, 'source.write'],
    ['a fetch', null, 'node.files.fetch'],
    ['a drop', null, 'node.files.put'],
  ];
  for (const [what, bar, kind, detail = {}] of cases) {
    it(`${bar ? 'links only' : 'gives thumbs'} for ${what}`, () => {
      const approval = /** @type {Approval} */ ({ kind, detail, ref: 'K7Q2' });
      assert.equal(chatBar(approval), bar);
    });
  }

  it('has a case for every kind Vespiary files', () => {
    const covered = new Set(cases.map(([, , kind]) => kind));
    const filed = [...SYSTEM_APPROVAL_KINDS, ...JOB_BOUND_KINDS];
    assert.deepEqual(
      filed.filter(kind => !covered.has(kind)),
      [],
      'decide for a new kind whether chat may approve it'
    );
  });

  for (const [choices, line] of /** @type {const} */ ([
    [['another', 'cancel'], /runs one more round/],
    [['cancel'], /cancels the loop\. The choices are on the dashboard/],
  ])) {
    it(`words the answer to a review loop with ${choices.join(' and ')}`, async () => {
      const { text } = await announced(
        {
          kind: 'approval',
          summary: 'Review stuck',
          detail: { type: 'decision_request', choices: [...choices] },
        },
        { system: true }
      );
      assert.match(text, line);
    });
  }
});
