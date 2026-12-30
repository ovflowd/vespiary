import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createSecrets } from '#core/secrets.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { accountsAnswer } from '../login-protocol.mjs';
import { accountsToSend } from '../node-accounts.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Account } from '../../services/models.d.ts' */

const secrets = createSecrets(TEST_KEY);
const primary = secrets.primaryId;

/**
 * @param {string[]} ids - The accounts a node has
 * @returns {{ id: string; signedIn: boolean; problem: string; }[]} The login report of each account.
 */
const report = ids =>
  ids.map(id => ({ id, signedIn: true, problem: 'anything a node says' }));

for (const driver of DRIVERS) {
  describe(`what a primary tells its nodes of their accounts (${driver})`, () => {
    /** @type {TestServices} */
    let t;

    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    /**
     * @param {string} label - Its label
     * @param {'cli_login' | 'api_key'} [authKind] - What it signs in with
     * @returns {Promise<Account>} The created account.
     */
    const account = (label, authKind = 'cli_login') =>
      reviewedAccount(t.services, {
        provider: 'codex',
        label,
        authKind,
        weight: 3,
        ...(authKind === 'api_key' && { secret: 'sk-made-up' }),
      });

    it('tells an account it has from one it deleted and one it does not know', async () => {
      const kept = await account('kept');
      const waits = await account('waits');
      await t.services.accounts.update(waits.id, { enabled: false });
      await t.services.kv.delete('integration.terms', `codex:${waits.id}`);
      const deleted = await account('deleted');
      await t.services.accounts.remove(deleted.id);
      const secret = await account('secret', 'api_key');
      const ids = [kept.id, waits.id, deleted.id, secret.id, 'ac_0strange'];
      const { services } = t;
      const answer = await accountsToSend({ services, secrets }, report(ids));
      assert.deepEqual(answer, {
        primary,
        byId: {
          [kept.id]: {
            label: 'kept',
            weight: 3,
            enabled: true,
            terms: { version: TERMS.codex.version, person: 'Owner', at: 1 },
          },
          [waits.id]: {
            label: 'waits',
            weight: 3,
            enabled: false,
            terms: null,
          },
          [deleted.id]: 'deleted',
          [secret.id]: null,
          ac_0strange: null,
        },
      });
      assert.deepEqual(accountsAnswer.parse(answer), answer);
    });

    it('says nothing to a report it cannot read', async () => {
      await account('kept');
      const { services } = t;
      for (const logins of [
        undefined,
        'all',
        [{ id: '__proto__' }],
        [{ id: '../../etc' }],
        report(Array.from({ length: 501 }, (_, n) => `ac_${n}`)),
      ]) {
        const answer = await accountsToSend({ services, secrets }, logins);
        assert.deepEqual(answer, { primary, byId: {} });
      }
    });
  });
}
