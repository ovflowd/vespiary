import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { poll } from '#git/ci/observer.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { fakeActions, unpaid } from '#test/fake-actions.mjs';

import { deliverInbox } from '../notification-delivery.mjs';
import { cleanupHarness, dms } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/harness.mjs';
import { linkChat } from './fixtures/link-chat.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

cleanupHarness(
  () => h,
  () => {
    h = null;
  }
);

it('sends one message per red step, also after two restarts', async () => {
  h = await createHarness({
    channels: [
      {
        id: 'tg',
        platform: 'telegram',
        secrets: { botToken: '123:abc' },
        group: '-100123',
      },
    ],
  });
  const { services, clock, hub } = h;
  const person = await services.people.get('Bob');
  await linkChat(h, person.id, 'tg', { from: '456', chatId: '456' });
  h.sent('tg').length = 0;
  await services.kv.set('notification-delivery', `person:${person.id}`, {
    action: 'delivery',
    kinds: ['ci'],
    channels: ['telegram'],
    start: 0,
    end: 0,
  });
  await services.git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'test-account-credential',
    isDefault: true,
  });
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
  });
  const { state, fetch } = fakeActions();
  const sha = 'a'.repeat(40);
  state.tips.main = sha;
  state.runs.push({
    id: 1,
    name: 'Build',
    sha,
    conclusion: 'failure',
    jobs: [
      unpaid('Lint'),
      unpaid('Types'),
      { name: 'Linux', conclusion: 'failure' },
    ],
  });
  const ctx = { services, host: hostDeps(h, { fetch }) };
  const deps = {
    services,
    clock,
    hub,
    log: createLogger({ level: 'silent' }),
  };
  for (let start = 0; start < 3; start++) {
    await poll(ctx, true, true);
    await deliverInbox(deps);
    clock.advance(300000);
  }
  const sent = dms(h, 'tg').map(message => message.text);
  assert.equal(sent.length, 1);
  assert.match(
    sent[0],
    /CI red on main: 2 steps, first Build \/ (?:Lint|Types) · demo · GitHub did not start it because of a failed payment/
  );
  assert.match(
    sent[0],
    /CI red on main: Build \/ Linux · demo · The cause is not known yet\nhttps:\/\/github\.com\/acme\/demo\/actions\/runs\/1\/job\/102/
  );
});
