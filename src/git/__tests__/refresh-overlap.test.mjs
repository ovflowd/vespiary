import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';
import { TEST_KEY } from '#test/constants.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import * as here from '../credentials.mjs';
import { servicesOf } from '../personal.mjs';

/** The module once more, as in another server: its locks are its own. */
const peer = /** @type {typeof here} */ (
  await import(new URL('../credentials.mjs?peer', import.meta.url).href)
);

for (const driver of DRIVERS) {
  it(`does not wait for a refresh that ended with this server (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { git } = t.services;
    const killed = Promise.withResolvers();
    void git.refreshAlone('ga_1', async () => {
      killed.resolve(undefined);
      return new Promise(() => {});
    });
    await killed.promise;
    const again = git.refreshAlone('ga_1', async () => ({
      token: 'a1',
      expiresAt: null,
    }));
    const soon = await Promise.race([again, sleep(2000, null)]);
    // Lets one that waits for the lease end.
    t.clock.advance(MINUTE_MS);
    await again;
    assert.equal(soon?.token, 'a1');
  });

  it(`refreshes a login that a person holds themselves (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await addOwner(t, 'p_1');
    const services = servicesOf(t.services, 'p_1');
    const account = await services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'app',
      secret: JSON.stringify({ accessToken: 'a0', refreshToken: 'r0' }),
      expiresAt: t.clock.now() - 1000,
    });

    const { token } = await here.httpsToken(
      {
        services,
        host: {
          now: () => t.clock.now(),
          fetch: async () =>
            Response.json({ access_token: 'a1', expires_in: 7200 }),
        },
      },
      account
    );

    assert.equal(token, 'a1');
  });

  it(`uses a refresh token once when two servers need it (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    /** @type {(string | null)[]} */
    const used = [];
    const account = await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'app',
      secret: JSON.stringify({ accessToken: 'a0', refreshToken: 'r0' }),
      expiresAt: t.clock.now() - 1000,
    });
    const other = createServices({
      ...t,
      log: createLogger({ level: 'silent' }),
      secrets: createSecrets(TEST_KEY),
      nodeId: 'n_other',
    });
    const deps = (/** @type {typeof other} */ services) => ({
      services,
      host: {
        now: () => t.clock.now(),
        /** @type {typeof fetch} */
        fetch: async (_url, init) => {
          const form = new URLSearchParams(String(init?.body));
          used.push(form.get('refresh_token'));
          await sleep(50);

          return Response.json({
            access_token: `a${used.length}`,
            refresh_token: `r${used.length}`,
            expires_in: 7200,
          });
        },
      },
    });

    const tokens = await Promise.all([
      here.httpsToken(deps(t.services), account),
      peer.httpsToken(deps(other), account),
    ]);

    assert.deepEqual(used, ['r0']);
    assert.deepEqual(
      tokens.map(({ token }) => token),
      ['a1', 'a1']
    );
  });
}
