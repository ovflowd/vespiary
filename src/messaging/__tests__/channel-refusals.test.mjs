import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { createHarness, GROUP } from './fixtures/harness.mjs';

/** @import { GroupInfo, MemberInfo } from '../types.d.ts' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

afterEach(async () => {
  await h?.stop();
  h = null;
});

/**
 * A WhatsApp channel with a group (`wa`), a fresh one that needs pairing
 * (`fresh`), and Telegram ones with (`tg`) and without (`bare`) a group, all
 * on the memory platform, which pairs whatever it stands in for.
 * @returns {Promise<Harness>}
 */
const start = async () => {
  const harness = await createHarness({
    people: false,
    channels: [
      { id: 'wa', platform: 'whatsapp', group: GROUP },
      { id: 'fresh', platform: 'whatsapp', options: { needsPairing: true } },
      {
        id: 'tg',
        platform: 'telegram',
        group: '-1001234567890',
        secrets: { botToken: '123:abc' },
      },
      { id: 'bare', platform: 'telegram', secrets: { botToken: '123:abc' } },
    ],
  });
  // The Telegram channels start once their token resolves, after the others.
  await waitUntil(() =>
    ['wa', 'fresh', 'tg', 'bare'].every(
      id => harness.hub.describe(id).status !== 'stopped'
    )
  );

  return harness;
};

/**
 * The calls that need a connected channel.
 *
 * @param {Harness['hub']} hub
 * @param {string} id
 * @returns
 * {((() => Promise<GroupInfo[]>) | (() => Promise<MemberInfo[]>) | (() => Promise<{ ok: true; messageId: string; }>))[]}
 */
const connectedOnly = (hub, id) => [
  () => hub.groups(id),
  () => hub.members(id),
  () => hub.test(id),
];

describe('channel actions by state', () => {
  it('lets an unpaired WhatsApp channel pair, and nothing that needs the connection', async () => {
    h = await start();
    const hub = h.hub;
    await waitUntil(() => hub.describe('fresh').status === 'needs_pairing');
    for (const call of connectedOnly(hub, 'fresh')) {
      await assert.rejects(call(), {
        code: 'E_CONFLICT',
        message:
          'messaging channel fresh is not paired: pair it first (`vespiary messaging pair fresh`)',
      });
    }
    await assert.rejects(hub.logout('fresh'), {
      code: 'E_CONFLICT',
      message: /fresh is not paired: there is nothing to unlink/,
    });
    const pairing = await hub.pair('fresh');
    assert.match(pairing.qr ?? '', /^memory-qr-/);
  });

  it('refuses to pair a paired WhatsApp channel, which picks groups, tests and unlinks', async () => {
    h = await start();
    const hub = h.hub;
    await assert.rejects(hub.pair('wa'), {
      code: 'E_CONFLICT',
      message:
        /wa is already paired: to link another phone, unlink it first \(`vespiary messaging logout wa`\)/,
    });
    assert.equal(hub.describe('wa').linked, true);
    const groups = await hub.groups('wa');
    assert.equal(groups[0]?.id, GROUP);
    const sent = await hub.test('wa');
    assert.equal(sent.ok, true);
    await hub.logout('wa');
    const view = hub.describe('wa');
    assert.equal(view.status, 'needs_pairing');
    assert.equal(view.reason, 'logged_out', 'the dashboard offers to re-pair');
    assert.equal(view.linked, false);
    const event = await h.services.eventsLog.latest('messaging.status', {
      subjectId: 'wa',
    });
    assert.equal(event?.data.reason, 'logged_out');
    assert.equal(event?.data.linked, false);
    await hub.pair('wa');
    assert.equal(
      hub.describe('wa').reason,
      'pairing',
      'pairing again took over'
    );
  });

  it('never unlinks a WhatsApp channel that has no phone linked, whatever its status', async () => {
    h = await start();
    const hub = h.hub;
    await waitUntil(() => hub.describe('fresh').status === 'needs_pairing');
    assert.equal(hub.describe('fresh').linked, false);
    assert.equal(hub.describe('tg').linked, null, 'a token has no device');
    const fresh = h.platform('fresh').memory;
    for (const [status, detail] of /** @type {const} */ ([
      ['error', 'getaddrinfo EAI_AGAIN'],
      ['connecting', 'preparing a QR code'],
    ])) {
      fresh.setStatus(status, detail);
      await assert.rejects(hub.logout('fresh'), {
        code: 'E_CONFLICT',
        message:
          'messaging channel fresh is not paired: there is nothing to unlink',
      });
    }
  });

  it('records a change of reason alone, such as a pairing window opening', async () => {
    h = await start();
    await waitUntil(() => h?.hub.describe('fresh').status === 'needs_pairing');
    h.platform('fresh').memory.setStatus('needs_pairing', null, 'pairing');
    await waitUntil(async () => {
      const event = await h?.services.eventsLog.latest('messaging.status', {
        subjectId: 'fresh',
      });

      return event?.data.reason === 'pairing';
    });
    assert.equal(h.hub.describe('fresh').reason, 'pairing');
  });

  it('refuses a test message from a connected channel without a group', async () => {
    h = await start();
    await assert.rejects(h.hub.test('bare'), {
      code: 'E_CONFLICT',
      message:
        'messaging channel bare has no group yet: pick one first (`vespiary messaging groups bare`, then `vespiary messaging use-group bare` <group>)',
    });
    const groups = await h.hub.groups('bare');
    assert.ok(Array.isArray(groups));
  });

  it('never pairs or unlinks a token platform, whatever its adapter can do', async () => {
    h = await start();
    const hub = h.hub;
    for (const call of [
      () => hub.pair('tg'),
      () => hub.logout('tg'),
      async () => hub.qr('tg'),
    ]) {
      await assert.rejects(call(), {
        code: 'E_INVALID',
        message:
          /^telegram channels connect with a token: they have no pairing/,
      });
    }
    await hub.disconnect('tg');
    await assert.rejects(hub.pair('tg'), { code: 'E_INVALID' });
  });

  it('asks to connect a disconnected channel first, whatever the action', async () => {
    h = await start();
    const hub = h.hub;
    for (const id of ['wa', 'tg']) {
      await hub.disconnect(id);
      for (const call of connectedOnly(hub, id)) {
        await assert.rejects(call(), {
          code: 'E_CONFLICT',
          message: `messaging channel ${id} is disconnected: connect it first (\`vespiary messaging connect ${id}\`)`,
        });
      }
    }
    for (const call of [() => hub.pair('wa'), () => hub.logout('wa')]) {
      await assert.rejects(call(), {
        code: 'E_CONFLICT',
        message: /wa is disconnected: connect it first/,
      });
    }
  });

  it('asks to wait while a channel connects, and pairs a WhatsApp one meanwhile', async () => {
    h = await start();
    const hub = h.hub;
    h.platform('fresh').memory.setStatus('connecting', 'preparing a QR code');
    h.platform('tg').memory.setStatus('connecting');
    for (const id of ['fresh', 'tg']) {
      for (const call of connectedOnly(hub, id)) {
        await assert.rejects(call(), {
          code: 'E_UNAVAILABLE',
          message: new RegExp(`${id} is still connecting.*: try again`),
        });
      }
    }
    const pairing = await hub.pair('fresh');
    assert.match(pairing.qr ?? '', /^memory-qr-/);
    h.platform('wa').memory.setStatus('connecting', 'connection lost');
    await assert.rejects(hub.pair('wa'), {
      code: 'E_CONFLICT',
      message: /wa is already paired/,
    });
  });

  it('says what failed when a channel is in error, and lets it reconnect or unlink', async () => {
    h = await start();
    const hub = h.hub;
    h.platform('wa').memory.setStatus('error', 'WhatsApp refused this account');
    for (const call of connectedOnly(hub, 'wa')) {
      await assert.rejects(call(), {
        code: 'E_UNAVAILABLE',
        message:
          'messaging channel wa is in error (WhatsApp refused this account): reconnect it once that is fixed (`vespiary messaging connect wa`)',
      });
    }
    await assert.rejects(hub.pair('wa'), {
      code: 'E_CONFLICT',
      message: /wa is already paired: to link another phone, unlink it first/,
    });
    await hub.logout('wa');
    assert.equal(hub.describe('wa').status, 'needs_pairing');
  });

  it('asks to enable a disabled channel first, unless it could never pair', async () => {
    h = await createHarness({
      people: false,
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        { id: 'off', platform: 'whatsapp', enabled: false },
        {
          id: 'tg-off',
          platform: 'telegram',
          enabled: false,
          secrets: { botToken: '123:abc' },
        },
      ],
    });
    await assert.rejects(h.hub.pair('off'), {
      code: 'E_CONFLICT',
      message:
        'messaging channel off is disabled: enable it first (`vespiary messaging enable off`)',
    });
    await assert.rejects(h.hub.groups('tg-off'), {
      code: 'E_CONFLICT',
      message: /tg-off is disabled: enable it first/,
    });
    await assert.rejects(h.hub.pair('tg-off'), {
      code: 'E_INVALID',
      message: /telegram channels connect with a token/,
    });
  });
});
