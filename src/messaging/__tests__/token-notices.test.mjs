import assert from 'node:assert/strict';
import { it } from 'node:test';

import { structuredAlert } from '#services/alerts.mjs';

import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

it('sends what the token guard tells at once, whatever the settings say', async () => {
  const h = await createHarness({
    channels: [
      {
        id: 'wa',
        platform: 'whatsapp',
        group: GROUP,
        groupMessages: ['alerts'],
      },
    ],
    messaging: {
      notifications: {
        defaults: { errors: 'never', warnings: 'never', messages: 'never' },
        quietStart: '00:00',
        quietEnd: '23:59',
      },
      rateLimit: { perHour: 1 },
    },
  });

  try {
    const services = h.services;
    const bob = await services.people.get('Bob');

    await services.settings.update('instance', {
      publicUrl: 'https://vespiary.example',
    });
    const alert = (/** @type {Record<string, unknown>} */ data) =>
      services.eventsLog.append('alert', {
        data: structuredAlert(null, data),
      });

    await alert({
      kind: 'token.guard',
      level: 'error',
      alertTitle:
        'Token guard held “script” at 203.0.113.9: this token was made less than an hour ago',
      text: 'Client: curl/8. It tried: Download a backup with all data.',
    });
    await alert({
      kind: 'token.address',
      level: 'warn',
      alertTitle: 'A new address used the token “bobs”: 203.0.113.9',
      text: 'Client: agent/2. If that was not you, revoke the token.',
      tellPerson: bob.id,
    });
    await h.hub.progress.idle();
    await h.hub.drainOutbox();

    const sent = h.sent();
    const to = (/** @type {string} */ phone) =>
      sent
        .flatMap(item =>
          item.type === 'dm' && item.to === phone ? [item.text] : []
        )
        .join('\n');

    assert.match(to(PHONES.alice), /Token guard held “script”/);
    assert.match(
      to(PHONES.alice),
      /Client: curl\/8\. It tried: Download a backup/
    );
    assert.match(
      to(PHONES.alice),
      /To do: open API tokens under System: https:\/\/vespiary\.example\/system/
    );
    assert.match(to(PHONES.alice), /A new address used the token “bobs”/);
    assert.match(to(PHONES.bob), /A new address used the token “bobs”/);
    assert.match(to(PHONES.bob), /Client: agent\/2/);
    assert.doesNotMatch(to(PHONES.bob), /Token guard held/);
    assert.deepEqual(
      sent.filter(item => item.type === 'group'),
      []
    );

    const [held] = await services.eventsLog.list({ types: ['alert'] });
    // The Alerts page shows it under the title.
    const { message } = /** @type {any} */ (held.data.details);
    assert.match(message, /It tried: Download a backup/);
  } finally {
    await h.stop();
  }
});
