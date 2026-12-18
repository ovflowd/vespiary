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
const { PeopleDialogs, platformsOf } = await import('../people.mjs');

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
