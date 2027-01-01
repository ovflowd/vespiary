import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createSecrets } from '#core/secrets.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { FORWARDS } from '../constants.mjs';
import { createForwardsService, forwardTarget } from '../forwards.mjs';

/** @import { ServiceDeps } from '../types.d.ts' */

const DAY_MS = 86_400_000;
const target = {
  host: 'gpu-box.example',
  port: 22,
  user: 'me',
  hostKey: 'ssh-ed25519 AAAAhost',
};
const pair = { publicKey: 'ssh-ed25519 AAAAkey', privateKey: 'PRIVATE' };

for (const driver of DRIVERS) {
  describe(`SSH connections to nodes (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let s;
    beforeEach(async () => {
      s = await createTestServices({ driver });
    });
    afterEach(() => s.cleanup());

    const make = () =>
      s.services.joinCodes.create({
        label: 'box',
        ownerId: 'cli',
        ttl: null,
        forward: { target, ...pair },
      });

    const kept = () => s.services.kv.keys(FORWARDS);

    it('keep the private key sealed, and show it to nobody', async () => {
      const code = await make();
      const row = await s.store.get(
        'SELECT value FROM kv WHERE namespace = ? AND key = ?',
        [FORWARDS, code.id]
      );
      assert.doesNotMatch(String(row?.value), /PRIVATE/);

      const listed = await s.services.forwards.list();
      assert.deepEqual(listed, [
        {
          id: code.id,
          target,
          publicKey: pair.publicKey,
          tokenId: code.id,
          name: 'box',
          nodeId: null,
        },
      ]);
      const secret = await s.services.forwards.privateKey(code.id);
      assert.equal(secret, 'PRIVATE');
    });

    it('show without the master key, which only the private key needs', async () => {
      const code = await make();
      const { store, clock } = s;
      const secrets = createSecrets(Buffer.alloc(32, 8));
      const deps = /** @type {ServiceDeps} */ (
        /** @type {unknown} */ ({ store, clock, secrets })
      );
      const member = createForwardsService(deps);

      const [forward] = await member.list();
      assert.deepEqual(forward?.target, target);
      await assert.rejects(member.privateKey(code.id), /decrypted/);
    });

    for (const swaps of [true, false]) {
      it(`go to the token a machine joins with, and stay the same (${swaps ? 'swapped' : 'the code itself'})`, async () => {
        const code = await make();
        const swapped = swaps ? s.services.joinCodes.swap(code.id) : code;
        const token = await swapped;
        assert.ok(token);
        const before = await kept();
        assert.deepEqual(before, [code.id], 'it is still the code’s');

        await s.services.joinCodes.bind(token.id, 'n_box');

        const [forward, ...others] = await s.services.forwards.list();
        assert.deepEqual(others, []);
        assert.equal(forward?.id, code.id);
        assert.equal(forward?.tokenId, token.id);
        assert.equal(forward?.nodeId, 'n_box');
        const secret = await s.services.forwards.privateKey(token.id);
        assert.equal(secret, 'PRIVATE');
        s.clock.advance(2 * DAY_MS);
        const later = await s.services.forwards.list();
        assert.equal(later.length, 1, 'it lives as long as the node');
      });
    }

    it('end with their token, and their keys go', async () => {
      const revoked = await make();
      await s.services.tokens.revoke(revoked.id);
      const unused = await make();
      s.clock.advance(DAY_MS - 1000);
      const live = await make();
      s.clock.advance(2000);

      const listed = await s.services.forwards.list();
      assert.deepEqual(
        listed.map(({ id }) => id),
        [live.id]
      );
      const before = await kept();
      assert.equal(before.length, 3);
      const left = await s.services.forwards.dropEnded();
      assert.deepEqual(left, listed);
      const after = await kept();
      assert.deepEqual(after, [live.id]);
      await assert.rejects(s.services.forwards.privateKey(unused.id), {
        code: 'E_NOT_FOUND',
      });

      // Without a leader to do it, the hourly cleaning does.
      await s.services.tokens.revoke(live.id);
      await s.services.tokens.prune();
      const pruned = await kept();
      assert.deepEqual(pruned, []);
    });

    it('move with the machine and keep their key, or end', async () => {
      const code = await make();
      await s.services.joinCodes.bind(code.id, 'n_box');
      const moved = { ...target, host: '203.0.113.7', port: 2222 };

      await s.services.forwards.update('n_box', moved);

      const [forward] = await s.services.forwards.list();
      assert.deepEqual(forward?.target, moved);
      assert.equal(forward?.publicKey, pair.publicKey);
      assert.equal(forward?.changedAt, s.clock.now());
      const secret = await s.services.forwards.privateKey(code.id);
      assert.equal(secret, 'PRIVATE');

      await s.services.forwards.update('n_box', null);
      const left = await kept();
      assert.deepEqual(left, []);
      await assert.rejects(s.services.forwards.update('n_box', moved), {
        code: 'E_NOT_FOUND',
        message: /holds no SSH connection to node n_box/,
      });
    });

    it('stay ended when somebody moves the machine at the same moment', async () => {
      for (let i = 0; i < 5; i += 1) {
        const code = await make();
        await s.services.joinCodes.bind(code.id, `n_box${i}`);

        await Promise.allSettled([
          s.services.forwards.update(`n_box${i}`, target),
          s.services.forwards.update(`n_box${i}`, null),
        ]);

        const left = await kept();
        assert.deepEqual(left, []);
      }
    });
  });
}

describe('where a machine is', () => {
  /** @type {[string, Record<string, unknown>][]} */
  const refused = [
    ['a host that ssh would read as an option', { host: '-oProxyCommand=id' }],
    ['a user that does', { user: '-v' }],
    ['a host with a space', { host: 'a b' }],
    ['no port', { port: 0 }],
    ['another kind of host key', { hostKey: 'ssh-rsa AAAA' }],
    ['a second line in the host key', { hostKey: 'ssh-ed25519 AAAA\n* x' }],
  ];

  for (const [what, more] of refused) {
    it(`cannot be ${what}`, () => {
      assert.ok(!forwardTarget.safeParse({ ...target, ...more }).success);
    });
  }

  it('can be a name or an address', () => {
    for (const host of ['gpu-box', '203.0.113.7', '2001:db8::7']) {
      assert.ok(forwardTarget.safeParse({ ...target, host }).success, host);
    }
  });
});
