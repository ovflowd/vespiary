import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { grantsOf } from '#access/groups.mjs';

import {
  groupAction,
  personAction,
  projectAction,
  settingsAction,
} from '../sensitive-words.mjs';

/** @import { Membership, Person } from '#services/types.d.ts' */

/**
 * A person with some fields.
 *
 * @param {Partial<Person>} fields - What is not the default
 * @returns {Person} The person
 */
const person = fields => {
  const { roles = ['member'], permissions = null } = fields;

  return /** @type {Person} */ ({
    id: 'pe_1',
    name: 'Bob',
    roles,
    permissions,
    // As the store reads them for somebody no group was saved for.
    groups: fields.groups ?? grantsOf({ roles, permissions }),
    identities: {},
    ...fields,
  });
};

/**
 * Permissions for one project and one chat group, with some fields changed.
 *
 * @param {Partial<NonNullable<Person['permissions']>>} fields - What differs
 * @returns {Pick<Person, 'permissions'>} The permissions
 */
const permitted = fields => ({
  permissions: /** @type {NonNullable<Person['permissions']>} */ ({
    actions: ['ask'],
    projects: ['web'],
    chats: ['group'],
    channels: ['wa'],
    ...fields,
  }),
});

/**
 * One group somebody is in.
 *
 * @param {string} name - The group
 * @param {Membership['permissions']} permissions - What it allows
 * @param {string[] | null} names - Its projects
 * @returns {Membership} The membership
 */
const member = (name, permissions, names) => ({
  group: `gr_${name}`,
  name,
  permissions,
  projects: names && names.map(item => `p_${item}`),
  ...(names && { projectNames: names }),
});

/**
 * The people in a group.
 *
 * @param {number} count - How many are in it
 * @returns {Person[]} The people
 */
const members = count =>
  ['Bob', 'Carol', 'Dan', 'Eve', 'Fay']
    .slice(0, count)
    .map(name => person({ name }));

/**
 * The sentence of a change, or null.
 *
 * @param {Partial<Person>} before - The person's fields
 * @param {Partial<Person>} changes - What changes
 * @returns {string | null} The sentence
 */
const said = (before, changes) =>
  personAction(person(before), person({ ...before, ...changes }), changes)
    ?.sentence ?? null;

describe('what a change of a person does', () => {
  it('names everything it gives, and nothing for what it takes away', () => {
    assert.equal(
      said({}, { roles: ['owner'], identities: { telegram: ['1', '2'] } }),
      'Make Bob an owner and connect 1 on Telegram and 2 on Telegram to Bob'
    );
    assert.equal(
      said({ identities: { slack: ['U1'] } }, { identities: {} }),
      null
    );
    assert.equal(said({ roles: ['owner'] }, { roles: ['approver'] }), null);
    assert.equal(said({}, { name: 'Robert', description: 'x' }), null);
  });

  it('knows a number again that was stored before numbers were normalized', () => {
    const before = { identities: { whatsapp: ['+49 151 1234567'] } };
    assert.equal(
      said(before, { identities: { whatsapp: ['491511234567'] } }),
      null
    );
    // A change of something else keeps the number as it is stored.
    assert.equal(said(before, { description: 'x' }), null);
    assert.equal(said(before, { roles: ['observer'] }), null);
    assert.equal(
      said(before, { identities: { whatsapp: ['491511234567', '4930'] } }),
      'Connect 4930 on WhatsApp to Bob'
    );
  });

  it('sees a right that only a second role or cleared permissions give', () => {
    const limited = {
      actions: /** @type {const} */ (['ask']),
      projects: ['web'],
      chats: /** @type {const} */ (['dm', 'group']),
      channels: null,
    };
    const permissions = /** @type {Person['permissions']} */ (
      /** @type {unknown} */ (limited)
    );
    assert.equal(
      said({ permissions }, { permissions: null }),
      'Let Bob talk to the orchestrator and post requests in every project'
    );
    assert.equal(
      said({ permissions }, { roles: ['member', 'approver'] }),
      'Make Bob an approver who may talk to the orchestrator in web'
    );
  });

  it('says what somebody may do when it is not what their role says', () => {
    const everything = /** @type {Person['permissions']} */ ({
      actions: ['ask', 'request', 'queue', 'approve'],
      projects: null,
      chats: ['dm', 'group'],
      channels: null,
    });
    assert.equal(
      said({}, { roles: ['observer'], permissions: everything }),
      'Make Bob an observer who may talk to the orchestrator, post requests, decide approvals and change the queue in every project'
    );
    assert.equal(
      said({ permissions: everything }, { roles: ['owner'] }),
      'Make Bob an owner'
    );
  });

  it('names the chats it opens, and sees nothing given with no action left', () => {
    const before = permitted({});
    const may = 'Let Bob talk to the orchestrator in web, also in';
    assert.equal(
      said(before, permitted({ chats: ['dm', 'group'] })),
      `${may} private chats`
    );
    assert.equal(
      said(before, permitted({ channels: ['wa', 'secret-room'] })),
      `${may} the chat channel “secret-room”`
    );
    assert.equal(
      said(before, permitted({ chats: ['dm'], channels: null })),
      `${may} private chats and in every chat channel`
    );
    assert.equal(
      said(before, {
        roles: ['observer'],
        ...permitted({ chats: ['dm', 'group'] }),
      }),
      'Make Bob an observer who may talk to the orchestrator in web, also in private chats'
    );
    assert.equal(
      said(before, { roles: ['approver'], permissions: null }),
      'Make Bob an approver, also in private chats and in every chat channel'
    );
    const limited = person({
      permissions: /** @type {any} */ ({ chats: ['dm'], channels: ['wa'] }),
      groups: [...grantsOf({ roles: ['member'] })],
    });
    const roles = /** @type {Person['roles']} */ (['observer']);
    assert.equal(
      personAction(limited, person({ roles }), { roles, permissions: null })
        ?.sentence,
      'Make Bob an observer, also in group chats and in every chat channel'
    );
    assert.equal(
      said(
        before,
        permitted({
          actions: [],
          chats: ['dm', 'group'],
          channels: null,
        })
      ),
      null
    );
    assert.equal(
      said(before, permitted({ actions: [], projects: null })),
      'Let Bob look at every project',
      'the dashboard still shows them'
    );
  });

  it('asks for any field nobody has decided about', () => {
    assert.equal(
      said({}, /** @type {any} */ ({ landsAlone: true })),
      'Change what Bob may do'
    );
  });

  it('names what each new group allows and where, and no other', () => {
    const read = member('Read', ['ask'], null);
    const before = {
      roles: /** @type {Person['roles']} */ (['observer']),
      groups: [read, member('Reviewers', ['approve'], ['web'])],
    };
    /**
     * @param {Partial<Person>} changes - What changes
     * @returns {string | null} The sentence for the change, or null.
     */
    const after = changes => said(before, changes);
    assert.equal(
      after({
        groups: [read, member('Reviewers', ['approve'], ['web', 'api'])],
      }),
      'Let Bob decide approvals in api (group “Reviewers”)'
    );
    assert.equal(
      after({ groups: [read, member('Reviewers', ['approve'], null)] }),
      'Let Bob decide approvals in every project (group “Reviewers”)'
    );
    assert.equal(after({ groups: [member('Read', ['ask'], ['web'])] }), null);
    assert.equal(
      said(
        { roles: ['observer'], groups: [] },
        { groups: [member('Say “yes”\nto all', [], ['web', 'api'])] }
      ),
      'Let Bob look at web and api (group “Say "yes" to all”)'
    );
    const quiet = permitted({ chats: ['group'], channels: null });
    assert.equal(
      said({ ...before, ...quiet }, { permissions: null }),
      'Listen to Bob in private chats'
    );
  });
});

describe('what a change of a group does', () => {
  it('names who is in it, and nothing for a new name', () => {
    const crew = {
      name: 'Crew',
      permissions: /** @type {['ask']} */ (['ask']),
    };
    const wider = {
      ...crew,
      permissions: /** @type {any} */ (['ask', 'queue']),
    };
    /**
     * @param {number} count - How many are in it
     * @returns {string | undefined} The sentence for that length, if any.
     */
    const sentence = count =>
      groupAction(crew, wider, members(count))?.sentence;
    assert.equal(
      sentence(2),
      'Let Bob and Carol change the queue (group “Crew”)'
    );
    assert.equal(
      sentence(5),
      'Let Bob, Carol, Dan and 2 more change the queue (group “Crew”)'
    );
    assert.equal(sentence(0), 'Let the group “Crew” change the queue');
    assert.equal(
      groupAction(wider, { ...crew, name: 'New' }, members(2)),
      null
    );
  });
});

describe('what a change of settings or a project does', () => {
  it('counts what it does not name, and hides no change', () => {
    const before = { a: 1, b: 1, c: 1, d: 1, e: 1 };
    const action = settingsAction([
      {
        section: 'security',
        before,
        after: { a: 2, b: 2, c: 2, d: 2, e: 2 },
      },
    ]);
    assert.equal(action?.sentence, 'Change A, B, C and 2 more in Security');
    // A list called `channels` elsewhere is no chat channel.
    const other = settingsAction([
      { section: 'security', before: {}, after: { channels: ['x'] } },
    ]);
    assert.equal(other?.sentence, 'Change Channels in Security');
  });

  it('says that a project is added, not changed', () => {
    const action = projectAction(
      null,
      /** @type {any} */ ({
        name: 'web',
        sourceKind: 'path',
        source: '/srv/web',
        setupCommand: 'npm ci',
      })
    );
    assert.equal(
      action?.sentence,
      'Let jobs run in the folder /srv/web and add the project web with its own Setup command'
    );
  });

  it('shows names on one line, cut, without characters that reorder text', () => {
    const action = projectAction(
      null,
      /** @type {any} */ ({
        name: 'web',
        sourceKind: 'path',
        source: `/srv/\u202e\n${'x'.repeat(200)}`,
      })
    );
    assert.ok(action);
    assert.doesNotMatch(action.sentence, /[\u202e\n]/);
    assert.ok(action.sentence.length < 130, action.sentence);
  });
});
