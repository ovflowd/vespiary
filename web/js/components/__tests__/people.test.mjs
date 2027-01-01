import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nodes, renderer } from '../../__tests__/nodes.mjs';
import { stubWindow } from '../../__tests__/window.mjs';

// The router reads the location when it loads.
stubWindow('#/people');
const { ProfileIdentities } = await import('../people/identities.mjs');
const { mayLink, PersonChat } = await import('../people/link-code.mjs');
const { filterPeople, platformsOf } = await import('../people.mjs');
const { permissionsText } = await import('../../lib/people.mjs');
const { authState } = await import('../../lib/session.mjs');

it('filterPeople matches names and aliases or selects a profile by id', () => {
  const people = [
    { id: 'a', name: 'Casey', aliases: ['Kit'] },
    { id: 'b', name: 'Alex' },
  ];
  for (const { term, selected, expected } of [
    { term: '', expected: ['a', 'b'] },
    { term: 'ale', expected: ['b'] },
    { term: 'kit', expected: ['a'] },
    { term: 'kit', selected: 'b', expected: ['b'] },
    { term: '', selected: 'missing', expected: [] },
  ]) {
    assert.deepEqual(
      filterPeople(people, term, selected).map(person => person.id),
      expected
    );
  }
});

describe('platformsOf', () => {
  it('is unknown until the channels load', () => {
    assert.equal(platformsOf(undefined), null);
  });

  it('lists each platform with a channel once, disabled ones included', () => {
    assert.deepEqual(
      platformsOf({
        channels: [
          { id: 'telegram', platform: 'telegram', enabled: true },
          { id: 'work', platform: 'slack', enabled: false },
          { id: 'family', platform: 'telegram', enabled: true },
        ],
      }),
      ['telegram', 'slack']
    );
    assert.deepEqual(platformsOf({ channels: [] }), []);
  });
});

describe('PersonChat', () => {
  const person = { id: 'p1', name: 'Casey', identities: {} };
  /**
   * @param {Record<string, unknown>} props - What differs from another
   * person's card without a passkey
   * @returns {any} What its chat accounts are given
   */
  const shown = props =>
    /** @type {any} */ (
      PersonChat({
        person,
        passkeys: 0,
        me: false,
        onLinkCode() {},
        ...props,
      })
    ).props;

  it('offers a link code for one’s own card, or somebody without a passkey', t => {
    const previous = authState.value;
    t.after(() => {
      authState.value = previous;
    });
    authState.value = /** @type {any} */ ({
      user: { rights: { admin: true } },
    });
    assert.ok(mayLink({ me: true, passkeys: 2 }));
    assert.ok(mayLink({ me: false, passkeys: 0 }));
    assert.ok(!mayLink({ me: false, passkeys: 1 }));
    assert.ok(!mayLink({ me: false }));
    assert.equal(typeof shown({}).onLink, 'function');
    assert.equal(shown({}).theirs, false);
    assert.equal(shown({ passkeys: 1 }).onLink, undefined);
    assert.equal(shown({ passkeys: 1 }).theirs, true);
    assert.equal(typeof shown({ passkeys: 1, me: true }).onLink, 'function');
    assert.equal(typeof shown({ me: true }).onProve, 'function');
    assert.equal(shown({ passkeys: 1 }).onProve, undefined);
  });

  it('only lists accounts in the directory', () => {
    const { onLink, theirs, editable } = shown({ directory: true });

    assert.deepEqual([onLink, theirs, editable], [undefined, false, false]);
  });
});

describe('ProfileIdentities', () => {
  const props = {
    person: { name: 'Casey', identities: { telegram: ['123'] } },
    editable: true,
    async onLink() {},
    async reload() {},
  };

  it('marks accounts no link code came from, with one step to prove them', () => {
    const person = {
      name: 'Casey',
      identities: { telegram: ['123', '456'] },
      provenIdentities: ['telegram:123'],
    };
    const expand = renderer(type => type.name === 'Unproven');
    /**
     * @param {(() => Promise<void>) | undefined} onProve - What makes a code
     * @returns {any[]} The chat accounts, expanded
     */
    const card = onProve =>
      nodes(expand(ProfileIdentities({ person, onProve })));
    const theirs = card(undefined);
    const own = card(async () => {});

    assert.deepEqual(
      own.filter(node => node.props.id).map(node => node.props.unproven),
      [false, true]
    );
    assert.match(JSON.stringify(own), /cannot approve from chat/);
    assert.match(JSON.stringify(own), /Prove an account/);
    assert.match(JSON.stringify(theirs), /Only .*Casey.*can prove one/);
    assert.doesNotMatch(JSON.stringify(theirs), /Prove an account/);
  });

  it('only offers setup after the channel list loads empty', () => {
    for (const platforms of [undefined, null, ['web'], ['telegram']]) {
      const tree = nodes(ProfileIdentities({ ...props, platforms }));
      assert.ok(!tree.some(node => node.type === 'a'));
    }
    const empty = nodes(ProfileIdentities({ ...props, platforms: [] }));
    const setup = empty.find(node => node.type === 'a');
    assert.equal(setup.props.href, '#/integrations/chat');
    assert.equal(setup.props.children, 'Connect a channel');
    assert.ok(empty.some(node => node.props.id === '123' && node.props.unlink));
  });
});

describe('permissionsText', () => {
  const own = {
    actions: ['ask', 'request'],
    projects: null,
    chats: ['dm', 'group'],
    channels: null,
  };

  it('says what the roles let a person do', () => {
    assert.equal(
      permissionsText({ roles: ['member'] }),
      'Can ask questions and request work.'
    );
    assert.equal(
      permissionsText({
        roles: ['owner'],
        permissions: { ...own, actions: [] },
      }),
      'Can do everything, in every project.'
    );
    assert.equal(
      permissionsText({ roles: [] }),
      'Can only read the dashboard.'
    );
  });

  it('names the limits of permissions of their own', () => {
    assert.equal(
      permissionsText({
        roles: ['member'],
        permissions: {
          ...own,
          actions: ['ask'],
          chats: ['dm'],
          projects: ['web'],
        },
      }),
      'Can ask questions, only in direct messages and for the project web. Set for this person, not by a role.'
    );
  });

  it('keeps the limits of someone who can only read', () => {
    assert.equal(
      permissionsText({
        roles: ['observer'],
        permissions: { ...own, actions: [], projects: ['web'] },
      }),
      'Can only read the dashboard, only for the project web. Set for this person, not by a role.'
    );
  });

  it('says so when a list allows nothing', () => {
    const permissions = { ...own, actions: ['ask'], projects: [] };
    assert.equal(
      permissionsText({
        roles: ['member'],
        permissions: { ...permissions, channels: [] },
      }),
      'Can ask questions, but in no channel and for no project. Set for this person, not by a role.'
    );
    assert.equal(
      permissionsText({
        roles: ['member'],
        permissions: { ...permissions, channels: ['c1', 'c2'] },
      }),
      'Can ask questions, only in the channels c1 and c2, but for no project. Set for this person, not by a role.'
    );
  });

  it('says what each group allows, and where', () => {
    const list = { ...own, actions: ['ask'] };
    const read = { group: 'read', permissions: ['ask'], projects: null };
    const triage = {
      group: 'triage',
      permissions: ['ask', 'request'],
      projects: null,
    };
    const ops = {
      group: 'gr_1',
      permissions: ['approve', 'queue'],
      projects: ['p_1'],
      projectNames: ['web'],
    };
    for (const [person, text] of [
      [
        { roles: ['member'], permissions: null, groups: [triage] },
        'Can ask questions and request work.',
      ],
      [
        { roles: ['observer'], permissions: list, groups: [read, ops] },
        'Can ask questions in every project; decide approvals and steer the queue for the project web.',
      ],
      [
        { roles: ['observer'], permissions: list, groups: [ops] },
        'Can decide approvals and steer the queue, only for the project web.',
      ],
      [
        {
          roles: ['observer'],
          permissions: { ...list, actions: [], projects: [] },
          groups: [],
        },
        'Can do nothing, not even read, while in no group.',
      ],
      [
        {
          roles: ['member'],
          permissions: { ...list, chats: ['dm'], channels: ['wa'] },
          groups: [{ group: null, permissions: ['ask'], projects: ['web'] }],
        },
        'Can ask questions, only in direct messages, in the channel wa and for the project web. Set for this person, not by a role.',
      ],
    ]) {
      assert.equal(permissionsText(person), text);
    }
  });
});
