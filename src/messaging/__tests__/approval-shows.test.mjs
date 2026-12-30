import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  GATE_OWNER_KIND,
  JOB_BOUND_KINDS,
  OWNER_APPROVAL_KINDS,
  SYSTEM_APPROVAL_KINDS,
} from '#services/constants.mjs';

import { approvableInChat } from '../approval-notices.mjs';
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
 * @param {{ kind: string, summary: string, detail: Record<string, unknown> }} request - What is asked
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
    summary: 'editing a security file: Edit /w/ci.yml',
    detail: {
      scope,
      tool: 'Edit',
      why: 'editing a security or system configuration file',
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

describe('what chat shows of an approval', () => {
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(() => h.stop());

  for (const [way, answer] of WAYS) {
    it(`names a tool call without arguments, and takes ${way}`, async () => {
      const asked = await toolCall({});
      assert.equal(
        asked.text.split('\n')[1],
        '- tool call: `github.delete_repo`',
        'first, so nothing before it can hide it'
      );
      assert.doesNotMatch(asked.text, /- arguments/);
      assert.match(asked.text, new RegExp(`yes ${asked.approval.ref}`));

      await answer(asked);
      const state = await stateOf(asked.approval);
      assert.equal(state, 'approved');
    });
  }

  it('says that a yes counts for every later call where the policy is once', async () => {
    const { text } = await toolCall({}, 'once');
    assert.equal(
      text.split('\n')[1],
      '- tool call: `github.delete_repo`, and every later call of this tool in this job, with any arguments'
    );
    const again = await toolCall({});
    assert.doesNotMatch(again.text, /every later call/);
  });

  // Made-up values: none may reach a chat message, in any shape.
  const VALUE = 'MadeUpValue4711';
  /** @type {[string, Record<string, unknown>, string][]} */
  const withArguments = [
    [
      'has plain ones',
      { owner: VALUE, per_page: 4711, dryRun: true },
      '- arguments, without their values: `owner`, `per_page`, `dryRun`',
    ],
    [
      'holds JSON in a text',
      { body: JSON.stringify({ user: 'bob', password: VALUE }) },
      '- arguments, without their values: `body`',
    ],
    [
      'holds an env file in a text',
      { env: `DB_PASSWORD="first ${VALUE}"\n` },
      '- arguments, without their values: `env`',
    ],
    [
      'holds a name and value pair',
      { variables: [{ name: 'DB_PASSWORD', value: VALUE }] },
      '- arguments, without their values: `variables`',
    ],
    [
      'has a name that is not plain',
      { repo: VALUE, [`${VALUE} \`x\``]: 1 },
      '- arguments, without their values: `repo` and others',
    ],
    [
      'has no plain name',
      { [VALUE]: VALUE, 're\u200Bpo': VALUE },
      '- arguments: not shown in chat',
    ],
    [
      'has very many',
      Object.fromEntries([...'abcdefghij'].map(name => [name, VALUE])),
      '- arguments, without their values: `a`, `b`, `c`, `d`, `e`, `f`, `g`, `h` and others',
    ],
  ];
  for (const [why, args, line] of withArguments) {
    it(`sends no argument value of a tool call that ${why}, and takes only a no`, async () => {
      const asked = await toolCall(args);
      const { approval, text } = asked;
      const place = new RegExp(
        `Approvals page or with \`vespiary approvals show ${approval.ref}\``
      );
      const lines = text.split('\n');
      const at = lines.indexOf('- tool call: `github.delete_repo`');
      assert.equal(lines[at + 1], line);
      assert.doesNotMatch(text, new RegExp(`yes ${approval.ref}`));
      assert.match(text, place);
      assert.match(text, new RegExp(`approvals approve ${approval.ref}`));

      for (const [way, answer] of WAYS) {
        await answer(asked);
        const state = await stateOf(approval);
        assert.equal(state, 'pending', way);
        assert.match(lastDm(), /^Not decided: /, way);
        assert.match(lastDm(), place, way);
      }
      await h.receive({
        from: PHONES.alice,
        text: `ok, what is ${approval.ref}?`,
      });

      await h.receive({ from: PHONES.alice, text: `no ${approval.ref}` });
      const state = await stateOf(approval);
      assert.equal(state, 'denied');
      const sent = h.sent().map(item => ('text' in item ? item.text : ''));
      assert.doesNotMatch(sent.join('\n'), /MadeUpValue|4711/);
    });
  }

  it('takes no yes to a tool call whose tool hides a character', async () => {
    const { approval, text } = await announced(
      {
        kind: 'mcp-server',
        summary: 'Allow a tool this time?',
        detail: { server: 'github', tool: 'delete\u200B', arguments: {} },
      },
      { system: true }
    );
    assert.doesNotMatch(text, new RegExp(`yes ${approval.ref}|\u200B`));
  });

  for (const [what, change] of /** @type {const} */ ([
    ['a short edit', [{ before: 'a: 1', after: 'a: 2' }]],
    ['a long edit', [{ content: 'x'.repeat(2000) }]],
    [
      'an edit with a secret in a form nothing masks',
      [{ content: '{"name":"PASSWORD","value":"hunter2hunter2"}' }],
    ],
  ])) {
    it(`names the file of ${what}, shows none of it and takes only a no`, async () => {
      const asked = await fileEdit({ change: [...change] });
      const { approval, text } = asked;
      assert.match(text, /^- file edit: `Edit \/w\/ci\.yml`$/m);
      assert.doesNotMatch(text, /hunter2|a: 2|xxxx/);
      assert.doesNotMatch(text, new RegExp(`yes ${approval.ref}`));
      assert.match(text, new RegExp(`approvals show ${approval.ref}`));

      for (const [way, answer] of WAYS) {
        await answer(asked);
        const state = await stateOf(approval);
        assert.equal(state, 'pending', way);
        assert.match(lastDm(), /holds more than a chat message shows/, way);
      }
      await h.receive({ from: PHONES.alice, text: `no ${approval.ref}` });
      const state = await stateOf(approval);
      assert.equal(state, 'denied');
    });
  }

  it("sends the orchestrator's edit to the dashboard for a passkey", async () => {
    const asked = await fileEdit(
      { change: [{ content: 'x' }] },
      'orchestrator'
    );
    assert.equal(asked.approval.kind, GATE_OWNER_KIND);
    assert.match(asked.text, /use your passkey on the dashboard/);
    await h.receive({ from: PHONES.alice, text: `yes ${asked.approval.ref}` });
    assert.match(lastDm(), /this needs your passkey/);
    const state = await stateOf(asked.approval);
    assert.equal(state, 'pending');
  });

  for (const scope of ['job', 'orchestrator']) {
    it(`takes only a no to an edit of a ${scope} that does not show its change`, async () => {
      const asked = await fileEdit({}, scope);
      const { approval, text } = asked;
      const [, how = ''] = text.split('\n');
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

  const whole = 'Allow this?';
  const long = 'x'.repeat(1000);
  /** What a yes to each kind allows, and whether a chat message holds all of it.
   * @type {[string, boolean, string, string?, Record<string, unknown>?][]} */
  const cases = [
    [
      'a command',
      true,
      'gate',
      whole,
      { scope: 'job', tool: 'Bash', why: 'w', command: 'git push', cwd: '/w' },
    ],
    [
      'a command with a glob in its summary',
      true,
      'gate',
      'removes files: rm *.log *.tmp',
      { command: 'rm *.log *.tmp' },
    ],
    [
      'a command with a detail no line shows',
      false,
      'gate',
      whole,
      { command: 'ls', script: 'x' },
    ],
    ['a command under a cut summary', false, 'gate', long, { command: 'ls' }],
    ['a question', true, 'deploy', whole],
    ['a cut question', false, 'deploy', long],
    [
      'a question with a detail no line shows',
      false,
      'deploy',
      whole,
      { target: 'prod' },
    ],
    ['a question with a cut detail', false, 'deploy', whole, { reason: long }],
    [
      'a question with a detail over two lines',
      false,
      'deploy',
      whole,
      { reason: 'a\nb' },
    ],
    [
      'a question with a link',
      false,
      'deploy',
      'Read [the plan](https://example.test/x)',
    ],
    ['a question with a code fence', false, 'deploy', 'Run ```now\nplease```'],
    [
      'a question with a code Discord replaces',
      false,
      'deploy',
      'rm <:a:123456>',
    ],
    ['a question with a spoiler', false, 'deploy', 'Deploy ||and delete||'],
    [
      'a question with a spoiler after double backticks',
      false,
      'deploy',
      'Fine. `` ` `` ||and delete|| ` done',
    ],
    [
      'a question with a link between escaped backticks',
      false,
      'deploy',
      'See \\`[the notes](https://example.test/x)\\`',
    ],
    [
      'a question with a spoiler its command repeats',
      false,
      'deploy',
      'Deploy x || and delete x ||',
      { command: 'x ||' },
    ],
    [
      'a question with a link its command repeats',
      false,
      'deploy',
      'Read [the plan](https://example.test/x)',
      { command: '](' },
    ],
    [
      'a command with a pipe in its summary',
      true,
      'gate',
      'removes files: rm -rf build || true',
      { command: 'rm -rf build || true' },
    ],
    [
      'a question with a hidden character',
      false,
      'deploy',
      'Allow\u200B this?',
    ],
    [
      'a question with a masked part',
      false,
      'deploy',
      'Use password=[redacted]',
    ],
    [
      'a question too long for one message',
      false,
      'deploy',
      whole,
      {
        cwd: 'a'.repeat(300),
        path: 'b'.repeat(300),
        project: 'c'.repeat(300),
        branch: 'd'.repeat(300),
        reason: 'e'.repeat(300),
      },
    ],
    [
      'a request with its options',
      true,
      'request',
      'Go?\nYes \u2014 go. No \u2014 stop (default on expiry).',
      { requestId: 'r', yes: 'go', no: 'stop', default: 'no' },
    ],
    [
      'a request whose options differ',
      false,
      'request',
      whole,
      { requestId: 'r', yes: 'go', no: 'stop', default: 'no' },
    ],
    [
      'a tool call without arguments',
      true,
      'mcp-server',
      whole,
      { server: 'a', tool: 'b', arguments: {} },
    ],
    [
      'a server declaration',
      false,
      'mcp-server',
      whole,
      { server: { name: 'a' }, revision: 'r' },
    ],
    ['an unsigned skill', false, 'unsigned-skill', whole, { name: 'a' }],
    [
      'one more review round',
      true,
      'approval',
      whole,
      { type: 'decision_request', choices: ['another'] },
    ],
    [
      'one more review round, cut',
      false,
      'approval',
      long,
      { type: 'decision_request', choices: ['another'] },
    ],
    ['an upgrade', true, 'updates.system', whole, { node: 'n', packages: [] }],
    ['a queue clear', true, 'queue.clear', whole, { count: 2 }],
    ['a held job', false, 'runner.job', whole, { jobId: 'j_1' }],
    ['a landing', false, 'land', whole, { queue: 'q' }],
    ['a review cap', false, 'review-cap', whole],
    ['a decision', false, 'orchestrator.decision', whole],
    [
      'a write back that only deletes',
      true,
      'source.write',
      'Write back to `nas:a__b`\n0 to add or change, 1 to delete\ndelete: `__init__.py`',
    ],
    [
      'a write back with contents',
      false,
      'source.write',
      'Write back to `nas:docs`\n1 to add or change, 0 to delete\nadd: `a`',
    ],
    [
      'a fetch',
      true,
      'node.files.fetch',
      'Fetch in:a/b from node n',
      { path: 'a/b' },
    ],
    [
      'a fetch with a cut path',
      false,
      'node.files.fetch',
      'Fetch in:a\u2026 from node n',
      { path: 'a/b' },
    ],
    [
      'a drop',
      true,
      'node.files.put',
      'Drop "a.txt" into in',
      { name: 'a.txt' },
    ],
    [
      'a drop with a cut name',
      false,
      'node.files.put',
      'Drop "a\u2026" into in',
      { name: 'a.txt' },
    ],
    ...['mcp.confirm', 'issue.write'].flatMap(
      kind =>
        /** @type {[string, boolean, string, string, Record<string, unknown>?][]} */ ([
          [`a ${kind} in full`, true, kind, whole, { whole: true }],
          [`a ${kind} that is cut`, false, kind, long, { whole: true }],
          [`a ${kind} that names only part`, false, kind, whole],
        ])
    ),
  ];
  for (const [what, chat, kind, summary = whole, detail = {}] of cases) {
    it(`${chat ? 'takes' : 'refuses'} a yes to ${what}`, () => {
      const approval = /** @type {Approval} */ ({
        kind,
        detail,
        summary,
        requestedBy: 'vespiary',
      });
      assert.equal(approvableInChat(approval), chat);
    });
  }

  it('has a case for every kind Vespiary files', () => {
    const covered = new Set(cases.map(([, , kind]) => kind));
    const filed = [
      ...SYSTEM_APPROVAL_KINDS,
      ...JOB_BOUND_KINDS,
      ...OWNER_APPROVAL_KINDS,
    ];
    assert.deepEqual(
      filed.filter(kind => kind !== GATE_OWNER_KIND && !covered.has(kind)),
      [],
      'decide for a new kind whether chat shows what a yes allows'
    );
  });

  for (const [kind, summary, detail] of /** @type {const} */ ([
    ['runner.job', 'Run job j_1', { jobId: 'j_1' }],
    ['issue.write', `Post comment: ${'x'.repeat(1000)}`, { whole: true }],
  ])) {
    for (const [way, answer] of WAYS) {
      it(`leaves a ${kind} open after ${way}, and takes a no`, async () => {
        const asked = await announced(
          { kind, summary, detail },
          { system: true }
        );
        const { approval, text } = asked;
        assert.doesNotMatch(text, new RegExp(`yes ${approval.ref}`));
        assert.match(text, new RegExp(`approvals approve ${approval.ref}`));
        if (kind === 'runner.job') {
          assert.match(text, /vespiary queue show j_1/);
        }

        await answer(asked);
        const state = await stateOf(approval);
        assert.equal(state, 'pending');
        await h.receive({ from: PHONES.alice, text: `no ${approval.ref}` });
        const denied = await stateOf(approval);
        assert.equal(denied, 'denied');
      });
    }
  }

  it('offers no yes to a review round whose question it cuts', async () => {
    const { approval, text } = await announced(
      {
        kind: 'approval',
        summary: `Review stuck. ${'x'.repeat(1000)}`,
        detail: { type: 'decision_request', choices: ['another', 'cancel'] },
      },
      { system: true }
    );
    assert.doesNotMatch(text, new RegExp(`yes ${approval.ref}`));
    assert.match(text, /chat shows only part of this/);
  });
});
