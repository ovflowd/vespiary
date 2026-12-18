import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { channelStatus } from '../kinds/chat.mjs';

const ON = { enabled: true, group: '-100' };

/**
 * A channel's status for one report from the leader.
 *
 * @param {string | null} state - The state reported
 * @param {{ reason?: string | null, detail?: string | null, channel?: any }} [rest]
 * - Its reason, its detail and the channel
 * @returns {{ status: string, detail: string | null }} The status
 */
const statusOf = (state, { reason = null, detail = null, channel = ON } = {}) =>
  channelStatus(channel, { state, reason, detail }, undefined);

describe('chat channel status', () => {
  it('reads needing a phone as a step left to do, whatever the reason', () => {
    for (const reason of [null, 'pairing', 'logged_out']) {
      assert.equal(
        statusOf('needs_pairing', { reason }).status,
        'needs_pairing'
      );
    }

    assert.deepEqual(
      statusOf('needs_pairing', {
        reason: 'logged_out',
        detail: 'logged out by WhatsApp; pair again',
      }),
      {
        status: 'needs_pairing',
        detail: 'logged out by WhatsApp; pair again',
      }
    );
  });

  it('keeps a channel pairing while it connects between QR codes', () => {
    assert.equal(
      statusOf('connecting', { reason: 'pairing' }).status,
      'needs_pairing'
    );
    assert.equal(statusOf('connecting').status, 'untested');
  });

  it('keeps real errors errors, a refused token too', () => {
    assert.deepEqual(statusOf('error', { detail: 'socket closed' }), {
      status: 'failing',
      detail: 'socket closed',
    });
    assert.equal(
      statusOf('error', { reason: 'credentials' }).status,
      'failing'
    );
  });

  it('asks for a group once connected without one', () => {
    assert.equal(statusOf('connected').status, 'ok');
    assert.equal(
      statusOf('connected', { channel: { enabled: true } }).status,
      'needs_setup'
    );
  });

  it('says disabled before anything the leader reported', () => {
    assert.equal(
      statusOf('error', { channel: { enabled: false, group: '-100' } }).status,
      'disabled'
    );
  });

  it('falls back to the last test, then to untested', () => {
    assert.deepEqual(
      channelStatus(
        ON,
        { state: null, reason: null, detail: null },
        { ok: false, detail: 'the group is gone', at: 1, stamp: 's' }
      ),
      { status: 'failing', detail: 'the group is gone' }
    );
    assert.equal(statusOf(null).status, 'untested');
  });
});
