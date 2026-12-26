import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { channelActions } from '../channel-actions.mjs';

const TOKEN_PLATFORMS = ['telegram', 'discord', 'slack'];

/**
 * A channel as GET /messaging/channels lists it.
 *
 * @param {Record<string, unknown>} fields - What differs from an enabled,
 * connected WhatsApp channel with a phone linked and no group
 * @returns {{ id: string; platform: string; enabled: boolean; status: string; group: null; reason: null; linked: boolean }} A channel as GET /messaging/channels lists it.
 */
const channel = fields => ({
  id: 'team',
  platform: 'whatsapp',
  enabled: true,
  status: 'connected',
  group: null,
  reason: null,
  linked: true,
  ...fields,
});

/**
 * The card's buttons, in order, the next step first.
 *
 * @param {Record<string, unknown>} fields
 * @returns {string[]} Labels, the primary one starred
 */
const buttons = fields => {
  const { next, more } = channelActions(channel(fields));

  return [...(next ? [`*${next.label}`] : []), ...more.map(b => b.label)];
};

describe('channelActions on WhatsApp', () => {
  it('only pairs while unpaired, with a hint', () => {
    const actions = channelActions(
      channel({ status: 'needs_pairing', linked: false })
    );
    assert.deepEqual(actions.next, { action: 'pair', label: 'Pair' });
    assert.match(actions.hint ?? '', /Scan a QR code/);
    assert.deepEqual(actions.more, []);
  });

  it("keeps pairing, under the window's own progress, while its window moves to a new QR code", () => {
    for (const status of ['needs_pairing', 'connecting']) {
      const actions = channelActions(
        channel({ status, reason: 'pairing', linked: false })
      );
      assert.deepEqual(
        actions,
        { next: { action: 'pair', label: 'Pair' }, hint: null, more: [] },
        status
      );
    }
  });

  it('re-pairs a session that was logged out', () => {
    const actions = channelActions(
      channel({ status: 'needs_pairing', reason: 'logged_out' })
    );
    assert.deepEqual(actions.next, { action: 'pair', label: 'Re-pair' });
    assert.match(actions.hint ?? '', /logged out/);
  });

  it('picks a group first once paired and connected, and can unlink', () => {
    assert.deepEqual(buttons({}), ['*Pick group', 'Disconnect', 'Unlink']);
    assert.match(channelActions(channel({})).hint ?? '', /group/);
  });

  it('tests the group it has, and never offers to pair again', () => {
    assert.deepEqual(buttons({ group: '120363000000000000@g.us' }), [
      'Test message',
      'Change group',
      'Disconnect',
      'Unlink',
    ]);
    assert.equal(channelActions(channel({ group: 'g' })).next, null);
  });

  it('offers nothing but Disconnect while a linked number reconnects', () => {
    assert.deepEqual(buttons({ status: 'connecting', group: 'g' }), [
      'Disconnect',
    ]);
  });

  it('reconnects or unlinks after an error, without a hint over the error', () => {
    const actions = channelActions(channel({ status: 'error', group: 'g' }));
    assert.deepEqual(buttons({ status: 'error', group: 'g' }), [
      '*Reconnect',
      'Unlink',
    ]);
    assert.equal(actions.hint, null);
  });

  it('never unlinks a number that was never linked, even after an error', () => {
    assert.deepEqual(buttons({ status: 'error', linked: false }), [
      '*Reconnect',
    ]);
    assert.deepEqual(
      buttons({ status: 'error', linked: null }),
      ['*Reconnect', 'Unlink'],
      'another node may not know; the API decides then'
    );
  });

  it('only connects when disconnected, and only enables when disabled', () => {
    assert.deepEqual(buttons({ status: 'stopped', group: 'g' }), ['*Connect']);
    assert.deepEqual(
      buttons({ enabled: false, status: 'disabled', group: 'g' }),
      ['*Enable']
    );
  });
});

describe('channelActions on token platforms', () => {
  for (const platform of TOKEN_PLATFORMS) {
    it(`${platform}: never pairs or unlinks, in any state`, () => {
      for (const status of [
        'connected',
        'connecting',
        'needs_pairing',
        'error',
        'stopped',
      ]) {
        for (const reason of [null, 'pairing', 'logged_out']) {
          for (const group of [null, 'g']) {
            const labels = buttons({
              platform,
              status,
              group,
              reason,
              linked: null,
            });
            assert.ok(
              !labels.some(label => /pair|Unlink/i.test(label)),
              `${status}, ${reason}: ${labels}`
            );
          }
        }
      }
    });

    it(`${platform}: asks for a new token first when the platform refused it`, () => {
      const actions = channelActions(
        channel({ platform, status: 'error', reason: 'credentials' })
      );
      assert.deepEqual(
        buttons({ platform, status: 'error', reason: 'credentials' }),
        ['*Edit token', 'Reconnect']
      );
      assert.equal(actions.hint, null, 'the error says what is wrong');
    });

    it(`${platform}: picks a chat when connected without one, then tests it`, () => {
      assert.deepEqual(buttons({ platform }), ['*Pick group', 'Disconnect']);
      assert.deepEqual(buttons({ platform, group: '-100123' }), [
        'Test message',
        'Change group',
        'Disconnect',
      ]);
    });

    it(`${platform}: needs a connection for groups and test messages`, () => {
      for (const status of ['connecting', 'error', 'stopped']) {
        const labels = buttons({ platform, status, group: '-100123' });
        assert.ok(
          !labels.some(label => /group|Test/.test(label)),
          `${status}: ${labels}`
        );
      }
      assert.deepEqual(buttons({ platform, status: 'error' }), ['*Reconnect']);
      assert.deepEqual(buttons({ platform, status: 'stopped' }), ['*Connect']);
    });
  }
});
