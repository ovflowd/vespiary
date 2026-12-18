import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/security?tab=signer' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { movedTab } = await import('../../security.mjs');
const { TABS: GIT_TABS } = await import('../../git.mjs');

describe('movedTab', () => {
  it('sends the old commit signing tab to Integrations → Git', () => {
    assert.equal(movedTab('signer'), '/integrations/git?tab=signing');
    assert.ok(GIT_TABS.some(tab => tab.id === 'signing'));
  });

  it('sends the old passkeys and invites tabs to People', () => {
    assert.equal(movedTab('passkeys'), '/people');
    assert.equal(movedTab('invites'), '/people');
  });

  it('keeps the tabs still on the page, and unknown ones, here', () => {
    for (const tab of ['sessions', 'tokens', 'gate', 'audit', 'nope']) {
      assert.equal(movedTab(tab), null);
    }
  });
});
