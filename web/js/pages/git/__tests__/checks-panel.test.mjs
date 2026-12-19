import assert from 'node:assert/strict';
import { it } from 'node:test';

globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations/git' },
  addEventListener() {},
});
const { targetsFor } = await import('../checks-panel.mjs');
const { api } = await import('../../../lib/api.mjs');

it('links doctor names to record ids and retries only the selected record', async t => {
  const post = t.mock.method(api, 'post', async () => ({}));
  const targets = targetsFor({
    profiles: [{ id: 'gp_1', name: 'claudio' }],
    accounts: [{ id: 'ga_2', label: 'Personal', lastCheck: { at: 123 } }],
  });
  const account = targets.get('git-account-Personal');
  const profile = targets.get('git-profile-claudio');
  assert.ok(account && profile);
  assert.equal(account.href, '#/integrations/git?tab=accounts&row=ga_2');
  assert.equal(profile.href, '#/integrations/git?tab=profiles&row=gp_1');
  assert.equal(account.at, 123);
  assert.equal(profile.at, 0);
  assert.equal(post.mock.callCount(), 0);
  await account.run();
  assert.equal(post.mock.callCount(), 1);
  assert.deepEqual(post.mock.calls[0]?.arguments, ['/git/accounts/ga_2/test']);
  await profile.run();
  assert.deepEqual(post.mock.calls[1]?.arguments, ['/git/profiles/gp_1/check']);
});
