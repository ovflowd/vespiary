import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as constants from '#services/constants.mjs';

import { allows, answerRule, howOf } from '../answers.mjs';

/** @import { Way } from '../answers.mjs' */

/** @type {Way[]} */
const WAYS = [
  'passkey',
  'session',
  'token',
  'role-token',
  'cli',
  'chat',
  'rule',
  'merge-queue',
  'mcp',
  'other',
];

const ANY = 'passkey session token role-token cli chat';
const PERSON = 'passkey token cli';
const NOT_CHAT = 'passkey session token role-token cli';

/**
 * A decision whose only option does something.
 *
 * @param {string} [type] - What choosing it does
 * @returns {{ kind: string, detail: Record<string, unknown> }} The approval
 */
const decision = type => ({
  kind: constants.DECISION_KIND,
  detail: { options: [{ label: 'Go', ...(type && { action: { type } }) }] },
});

/**
 * The table: who may answer, how a yes may arrive, and the line.
 *
 * @type {[string, Parameters<typeof answerRule>[0], Parameters<typeof answerRule>[1], string, string, string | null][]}
 */
const TABLE = [
  ['gate', { kind: 'gate', detail: {} }, {}, 'approve', ANY, null],
  [
    'gate.owner',
    { kind: 'gate.owner', detail: {} },
    {},
    'owner',
    'passkey cli',
    'approvals',
  ],
  ['request', { kind: 'request', detail: {} }, {}, 'approve', ANY, null],
  [
    'an MCP server',
    { kind: 'mcp-server', detail: {} },
    {},
    'owner',
    PERSON,
    'approvals',
  ],
  [
    'a tool call',
    { kind: 'mcp-server', detail: { tool: 'write' } },
    {},
    'owner',
    ANY,
    null,
  ],
  [
    'an unsigned skill',
    { kind: 'unsigned-skill', detail: {} },
    {},
    'owner',
    PERSON,
    'approvals',
  ],
  ...['mcp.confirm', 'queue.clear'].flatMap(
    /** @returns {typeof TABLE} */ kind => [
      [kind, { kind, detail: {} }, {}, 'confirm', ANY, null],
      [
        `${kind} for owners`,
        { kind, detail: { owner: true } },
        {},
        'owner',
        ANY,
        null,
      ],
    ]
  ),
  ['issue.write', { kind: 'issue.write', detail: {} }, {}, 'owner', ANY, null],
  ['runner.job', { kind: 'runner.job', detail: {} }, {}, 'approve', ANY, null],
  [
    'source.write',
    { kind: 'source.write', detail: {} },
    {},
    'approve',
    ANY,
    null,
  ],
  ...['node.files.fetch', 'node.files.put'].map(
    /** @returns {typeof TABLE[number]} */ kind => [
      kind,
      { kind, detail: {} },
      {},
      'system',
      ANY,
      null,
    ]
  ),
  [
    'updates.system',
    { kind: 'updates.system', detail: {} },
    {},
    'system',
    'passkey token role-token cli',
    'updates',
  ],
  [
    'another round',
    { kind: 'approval', detail: {} },
    { reviewChoice: 'another' },
    'manage',
    `${ANY} rule`,
    null,
  ],
  [
    'accepting findings',
    { kind: 'approval', detail: {} },
    { reviewChoice: 'land' },
    'manage',
    'passkey token',
    'landing',
  ],
  ['review-cap', { kind: 'review-cap', detail: {} }, {}, 'manage', ANY, null],
  ['land', { kind: 'land', detail: {} }, {}, 'authorize', 'merge-queue', null],
  ['a plain option', decision(), { option: 'Go' }, 'option', NOT_CHAT, null],
  ...[
    'request_clarification',
    'extend_review_cap',
    'cancel_review',
    'resume',
    'set_model',
    'cancel',
  ].map(
    /** @returns {typeof TABLE[number]} */ type => [
      type,
      decision(type),
      { option: 'Go' },
      'option',
      NOT_CHAT,
      null,
    ]
  ),
  [
    'land option',
    decision('land'),
    { option: 'Go' },
    'option',
    'passkey token',
    'landing',
  ],
  [
    'add_checks',
    decision('add_checks'),
    { option: 'Go' },
    'option',
    'passkey',
    'commands',
  ],
  ...['connect_channel', 'reauthorize', 'accept_terms'].map(
    /** @returns {typeof TABLE[number]} */ type => [
      type,
      decision(type),
      { option: 'Go' },
      'option',
      'passkey session',
      null,
    ]
  ),
  [
    'an unknown action',
    decision('delete_everything'),
    { option: 'Go' },
    'owner',
    'passkey cli',
    'approvals',
  ],
  [
    'an unlisted kind of Vespiary',
    { kind: 'packages.install', detail: {}, serverFiled: true },
    {},
    'owner',
    'passkey cli',
    'approvals',
  ],
  [
    'an unlisted kind of a caller',
    { kind: 'git.push', detail: {}, serverFiled: false },
    {},
    'approve',
    ANY,
    null,
  ],
  [
    'a kind named like a property of every object',
    { kind: 'constructor', detail: {}, serverFiled: true },
    {},
    'owner',
    'passkey cli',
    'approvals',
  ],
];

describe('who may answer, and how', () => {
  for (const [name, approval, answer, who, ways, line] of TABLE) {
    it(`is as the table says for ${name}`, () => {
      const rule = answerRule(approval, answer);

      assert.deepEqual(
        [rule.who, WAYS.filter(way => allows(rule, way)), rule.line],
        [who, ways.split(' '), line]
      );
    });
  }

  it('has a row for every kind that exists, so that old answers count', () => {
    const kinds = [
      ...constants.SYSTEM_APPROVAL_KINDS,
      'approval',
      'review-cap',
      'request',
      'gate',
      constants.GATE_OWNER_KIND,
    ];

    for (const kind of kinds) {
      const rule = answerRule({ kind, detail: {}, serverFiled: true });

      assert.equal(rule.legacy, true, kind);
    }
  });

  it('counts no answer without a record for what it does not know', () => {
    const kind = answerRule({
      kind: 'packages.install',
      detail: {},
      serverFiled: true,
    });
    const option = answerRule(decision('delete_everything'), { option: 'Go' });

    assert.deepEqual([kind.legacy, option.legacy], [false, false]);
  });
});

describe('how a yes arrived', () => {
  /** @type {[Parameters<typeof howOf>[0], Way][]} */
  const answers = [
    [{ via: 'web', freshPasskey: true }, 'passkey'],
    [{ via: 'web', passkeyConfirmed: true }, 'passkey'],
    [{ via: 'web' }, 'session'],
    [{ via: 'token', personId: 'p_1' }, 'token'],
    [{ via: 'token' }, 'role-token'],
    [{ via: 'socket' }, 'cli'],
    [{ via: 'telegram' }, 'chat'],
    [{ via: 'telegram:team' }, 'chat'],
    [{ via: 'standing-rule' }, 'rule'],
    [{ via: 'merge-queue' }, 'merge-queue'],
    [{ via: 'mcp' }, 'mcp'],
    [{ via: 'mqtt' }, 'other'],
    [{ via: 'mqtt:kitchen' }, 'other'],
    [{ via: 'cli' }, 'other'],
  ];

  it('reads the way from the decision', () => {
    for (const [given, way] of answers) {
      assert.equal(howOf(given), way, JSON.stringify(given));
    }
  });

  it('lets an unknown way approve nothing', () => {
    for (const [name, approval, answer] of TABLE) {
      const rule = answerRule(approval, answer);

      assert.equal(allows(rule, howOf({ via: 'mqtt' })), false, name);
    }
  });
});
