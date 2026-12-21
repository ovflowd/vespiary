import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nodes } from '../../__tests__/nodes.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/people' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { PersonForm } = await import('../forms/person-form.mjs');
const { PeopleDialogs } = await import('../people/dialogs.mjs');
const { ProfileIdentities } = await import('../people/identities.mjs');
const { filterPeople, platformsOf } = await import('../people.mjs');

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

describe('PeopleDialogs', () => {
  it('gives both person forms the chat platforms and where to set one up', () => {
    const forms = nodes(
      PeopleDialogs({
        adding: true,
        editing: { id: 'p1', name: 'Casey', identities: {} },
        linkCode: null,
        platforms: ['telegram'],
        chatSetup: '/setup/messaging',
        close: () => {},
        saved: () => {},
      })
    ).filter(node => node.type === PersonForm);
    assert.equal(forms.length, 2);
    for (const form of forms) {
      assert.deepEqual(form.props.platforms, ['telegram']);
      assert.equal(form.props.chatSetup, '/setup/messaging');
    }
  });
});

describe('ProfileIdentities', () => {
  const props = {
    person: { name: 'Casey', identities: { telegram: ['123'] } },
    onEdit() {},
    async reload() {},
  };

  it('only offers setup after the channel list loads empty', () => {
    for (const platforms of [undefined, null, ['web'], ['telegram']]) {
      const tree = nodes(ProfileIdentities({ ...props, platforms }));
      assert.ok(!tree.some(node => node.type === 'a'));
    }
    const empty = nodes(ProfileIdentities({ ...props, platforms: [] }));
    const setup = empty.find(node => node.type === 'a');
    assert.equal(setup.props.href, '#/integrations/chat');
    assert.equal(setup.props.children, 'Connect a channel');
    assert.ok(
      empty.some(node => node.props.label === 'Unlink Telegram ID 123')
    );
  });
});
