import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { allowToken } from '#test/allow-token.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { registerClient } from '../clients.mjs';
import { KV } from '../constants.mjs';
import { OAuthError } from '../errors.mjs';
import { parseParams, revokeForm, tokenForm } from '../forms.mjs';
import {
  challengeOf,
  endSignIn,
  exchangeCode,
  followApprover,
  refreshGrant,
  revokeToken,
  tokenScope,
} from '../grants.mjs';
import { createOAuthStore } from '../store.mjs';

/** @import { TokenPermission } from '#services/types.d.ts' */
/** @import { GrantDeps } from '../grants.mjs' */
/** @import { OAuthStore } from '../store.mjs' */
/** @import { OAuthClient, OAuthRole } from '../types.d.ts' */

const VERIFIER = 'v'.repeat(43);

/**
 * The moments of a token request a change of its approver can land in, after
 * their role was read.
 */
const MOMENTS = /** @type {const} */ ([
  'before the access token is stored',
  'once the refresh token is stored',
]);

/**
 * Whether a token request failed because its grant has ended.
 *
 * @param {unknown} error - What it threw
 * @returns {boolean} Whether it is `invalid_grant`
 */
const isInvalidGrant = error =>
  error instanceof OAuthError && error.error === 'invalid_grant';

/**
 * The id in an access token.
 *
 * @param {string} token - The access token
 * @returns {string} Its id
 */
const idOf = token => /^vsp_([a-z]+_[0-9a-z]+)_/.exec(token)?.[1] ?? '';

for (const driver of DRIVERS) {
  describe(`OAuth grants whose approver changes during a token request (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {OAuthStore} */
    let store;
    /** @type {GrantDeps} */
    let deps;
    /** @type {OAuthClient} */
    let client;
    /** @type {string} */
    let ana;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      store = createOAuthStore({ services: t.services, clock: t.clock });
      deps = { services: t.services, store, clock: t.clock };
      // As the MCP module does while it runs.
      t.services.people.onAccessChange(id => followApprover(deps, id));
      await t.services.people.create({ name: 'Stays', roles: ['owner'] });
      const person = await t.services.people.create({
        name: 'Ana',
        roles: ['owner'],
      });
      ana = person.id;
      const registered = await registerClient(deps, {
        redirect_uris: ['http://127.0.0.1:9/callback'],
        token_endpoint_auth_method: 'none',
      });
      const found = await store.getClient(String(registered.client_id));
      assert.ok(found);
      client = found;
    });
    afterEach(() => t.cleanup());

    /**
     * Redeems a code that Ana approved.
     *
     * @param {GrantDeps} [using] - Services and store, the real ones by
     * default
     * @param {OAuthRole} [role] - The role she gave
     * @param {TokenPermission[]} [permissions] - The boxes she ticked
     * @returns {ReturnType<typeof exchangeCode>} The tokens
     */
    const signIn = async (using = deps, role = 'admin', permissions) => {
      const now = t.clock.now();
      await store.putCode('code', {
        clientId: client.id,
        role,
        permissions,
        resource: 'http://127.0.0.1:7700/mcp',
        approvedBy: 'web:Ana',
        approvedById: ana,
        redirectUri: 'http://127.0.0.1:9/callback',
        codeChallenge: challengeOf(VERIFIER),
        createdAt: now,
        expiresAt: now + 60_000,
      });

      return redeem(using);
    };

    /**
     * Presents the code.
     *
     * @param {GrantDeps} [using] - Services and store, the real ones by
     * default
     * @returns {ReturnType<typeof exchangeCode>} The tokens
     */
    const redeem = (using = deps) =>
      exchangeCode(
        using,
        client,
        parseParams(tokenForm, { code: 'code', code_verifier: VERIFIER })
      );

    /**
     * Refreshes.
     *
     * @param {string} token - The refresh token
     * @param {GrantDeps} [using] - Services and store, the real ones by
     * default
     * @returns {ReturnType<typeof refreshGrant>} The new tokens
     */
    const refresh = (token, using = deps) =>
      refreshGrant(
        using,
        client,
        parseParams(tokenForm, { refresh_token: token })
      );

    /**
     * Services and store that make one change each time the token request
     * that uses them reaches a moment, until none is left.
     *
     * @param {(typeof MOMENTS)[number]} moment - When
     * @param {(() => Promise<unknown>)[]} changes - The changes, in order
     * @returns {GrantDeps} The services and store
     */
    const changingAt = (moment, ...changes) => {
      /**
       * Makes the next change if this is its moment.
       *
       * @param {(typeof MOMENTS)[number]} now - The moment reached
       * @returns {Promise<void>}
       */
      const reach = async now => {
        if (now === moment) {
          await changes.shift()?.();
        }
      };

      return {
        clock: t.clock,
        services: {
          ...t.services,
          tokens: {
            ...t.services.tokens,
            /** @type {typeof t.services.tokens.create} */
            create: async input => {
              await reach('before the access token is stored');

              return t.services.tokens.create(input);
            },
          },
        },
        store: {
          ...store,
          /** @type {OAuthStore['putRefresh']} */
          putRefresh: async (token, record) => {
            await store.putRefresh(token, record);
            await reach('once the refresh token is stored');
          },
        },
      };
    };

    /**
     * The roles of the client's access tokens that still work.
     *
     * @returns {Promise<(string | null)[]>} The roles
     */
    const liveRoles = async () => {
      const tokens = await t.services.tokens.list();

      return tokens
        .filter(token => token.scope === tokenScope(client.id))
        .map(token => token.role);
    };

    /**
     * Takes Ana's owner role.
     *
     * @returns {Promise<unknown>} The updated person
     */
    const demote = () => t.services.people.update(ana, { roles: ['approver'] });

    /**
     * Removes Ana from People.
     *
     * @returns {Promise<unknown>} Once she is removed
     */
    const remove = () => t.services.people.remove(ana);

    /**
     * Checks that a refresh is refused and leaves the client nothing.
     *
     * @param {string} token - The refresh token
     * @param {GrantDeps} using - Services and store
     * @returns {Promise<void>}
     */
    const assertEnds = async (token, using) => {
      await assert.rejects(refresh(token, using), isInvalidGrant);
      const roles = await liveRoles();
      assert.deepEqual(roles, [], 'no access token is left');
      const grants = await store.grantsOf(client.id);
      assert.deepEqual(grants, [], 'no refresh token is left');
    };

    for (const moment of MOMENTS) {
      it(`gives a refresh observer when they stop being an owner ${moment}`, async () => {
        const signedIn = await signIn();
        assert.equal(signedIn.scope, 'admin');
        const refreshed = await refresh(
          signedIn.refresh_token,
          changingAt(moment, demote)
        );
        const roles = await liveRoles();
        assert.deepEqual(roles, ['observer']);
        assert.equal(refreshed.scope, 'observer');
        const access = await t.services.tokens.verify(refreshed.access_token);
        assert.equal(access?.role, 'observer', 'the token it got works');
        const next = await refresh(refreshed.refresh_token);
        assert.equal(next.scope, 'observer', 'and so does its refresh token');
      });

      it(`gives a code for an operator only observer when they stop being an owner ${moment}`, async () => {
        const signedIn = await signIn(changingAt(moment, demote), 'operator');
        const roles = await liveRoles();
        assert.deepEqual(roles, ['observer']);
        assert.equal(signedIn.scope, 'observer');
      });

      it(`ends the grant when they are removed ${moment}`, async () => {
        const signedIn = await signIn();
        await assertEnds(signedIn.refresh_token, changingAt(moment, remove));
      });

      it(`ends the grant when they are limited to some projects ${moment}`, async () => {
        const project = await createProject(t.services);
        const signedIn = await signIn();
        await assertEnds(
          signedIn.refresh_token,
          changingAt(moment, () =>
            t.services.people.update(ana, {
              roles: ['member'],
              permissions: {
                actions: ['ask'],
                projects: [project.name],
                chats: ['dm'],
                channels: null,
              },
            })
          )
        );
      });
    }

    /**
     * Revokes a token as a person does, over the dashboard, REST or the CLI.
     *
     * @param {string} id - The token
     * @returns {Promise<void>}
     */
    const revokeAsPerson = async id => {
      await endSignIn(deps, id);
      await t.services.tokens.revoke(id);
    };

    for (const moment of MOMENTS) {
      it(`ends a sign-in whose token a person revokes ${moment}`, async () => {
        const signedIn = await signIn();
        // The new token if it is stored by then, else the one being replaced.
        const revoke = async () => {
          const tokens = await t.services.tokens.list();
          await revokeAsPerson(tokens[0]?.id ?? idOf(signedIn.access_token));
        };
        await assertEnds(signedIn.refresh_token, changingAt(moment, revoke));
      });
    }

    it('ends a sign-in with a permission list, also of a token nothing was noted for', async () => {
      const signedIn = await signIn(deps, 'observer', ['queue']);
      const id = idOf(signedIn.access_token);
      // As a version that noted no sign-in by token left it.
      const noted = await t.services.kv.delete(KV.access, id);
      assert.ok(noted);
      await revokeAsPerson(id);
      await assertEnds(signedIn.refresh_token, deps);
    });

    it('ends a sign-in by a token nothing was noted for, also once it was replaced', async () => {
      const signedIn = await signIn();
      const id = idOf(signedIn.access_token);
      // As a version that noted no sign-in by token left it.
      await t.services.kv.delete(KV.access, id);
      const next = await refresh(signedIn.refresh_token);
      await revokeAsPerson(id);
      await assertEnds(next.refresh_token, deps);
    });

    it('ends a sign-in whose code is being redeemed when a person revokes', async () => {
      const first = await signIn();
      const taken = {
        ...deps,
        store: {
          ...store,
          /** @type {OAuthStore['takeCode']} */
          takeCode: async code => {
            const record = await store.takeCode(code);
            await revokeAsPerson(idOf(first.access_token));

            return record;
          },
        },
      };
      await assert.rejects(signIn(taken), isInvalidGrant);
      const roles = await liveRoles();
      assert.deepEqual(roles, [], 'no access token is left');
      const grants = await store.grantsOf(client.id);
      assert.deepEqual(grants, []);
    });

    it('revokes the access token of a code redeemed while a revoke drops it', async () => {
      const first = await signIn();
      const now = t.clock.now();
      await store.putCode('waiting', {
        clientId: client.id,
        role: 'admin',
        resource: 'http://127.0.0.1:7700/mcp',
        approvedBy: 'web:Ana',
        approvedById: ana,
        redirectUri: 'http://127.0.0.1:9/callback',
        codeChallenge: challengeOf(VERIFIER),
        createdAt: now,
        expiresAt: now + 60_000,
      });
      /** @type {Awaited<ReturnType<typeof exchangeCode>> | undefined} */
      let second;
      const kv = {
        ...t.services.kv,
        /** @type {typeof t.services.kv.delete} */
        delete: async (namespace, key) => {
          if (namespace === KV.codes && !second) {
            second = await exchangeCode(
              deps,
              client,
              parseParams(tokenForm, {
                code: 'waiting',
                code_verifier: VERIFIER,
              })
            );
          }

          return t.services.kv.delete(namespace, key);
        },
      };
      const id = idOf(first.access_token);
      await endSignIn(
        {
          ...deps,
          store: createOAuthStore({
            services: { ...t.services, kv },
            clock: t.clock,
          }),
        },
        id
      );
      await t.services.tokens.revoke(id);
      assert.ok(second, 'the code was redeemed meanwhile');
      await assertEnds(second.refresh_token, deps);
    });

    it('forgets the sign-in of a token along with the token', async () => {
      const signedIn = await signIn();
      const next = await refresh(signedIn.refresh_token);
      await t.services.tokens.prune();
      const noted = await t.services.kv.keys(KV.access);
      assert.deepEqual(noted, [idOf(next.access_token)]);
    });

    it('ends the grant when they stop being an owner, then are removed', async () => {
      const signedIn = await signIn();
      await assertEnds(
        signedIn.refresh_token,
        changingAt('before the access token is stored', demote, remove)
      );
    });

    it('does not bring back a grant that a replay revoked when they stop being an owner', async () => {
      const signedIn = await signIn();
      const replayThenDemote = async () => {
        await assert.rejects(refresh(signedIn.refresh_token), isInvalidGrant);
        await demote();
      };
      await assertEnds(
        signedIn.refresh_token,
        changingAt('once the refresh token is stored', replayThenDemote)
      );
    });

    for (const moment of MOMENTS) {
      it(`ends a grant whose refresh token is presented again ${moment}`, async () => {
        const signedIn = await signIn();
        const again = () =>
          assert.rejects(refresh(signedIn.refresh_token), isInvalidGrant);
        await assertEnds(signedIn.refresh_token, changingAt(moment, again));
      });

      it(`ends a grant whose code is presented again ${moment}`, async () => {
        const again = () => assert.rejects(redeem(), isInvalidGrant);
        await assert.rejects(signIn(changingAt(moment, again)), isInvalidGrant);
        const roles = await liveRoles();
        assert.deepEqual(roles, []);
        const grants = await store.grantsOf(client.id);
        assert.deepEqual(grants, []);
      });
    }

    it('ends a grant whose code is presented again as soon as it is taken', async () => {
      const taken = {
        ...deps,
        store: {
          ...store,
          /** @type {OAuthStore['takeCode']} */
          takeCode: async code => {
            const record = await store.takeCode(code);
            await assert.rejects(redeem(), isInvalidGrant);

            return record;
          },
        },
      };
      await assert.rejects(signIn(taken), isInvalidGrant);
      const roles = await liveRoles();
      assert.deepEqual(roles, []);
    });

    it('ends the grant of the request that got a code that two presented', async () => {
      /** @type {Awaited<ReturnType<typeof redeem>> | undefined} */
      let first;
      const late = {
        ...deps,
        store: {
          ...store,
          /** @type {OAuthStore['putUsed']} */
          putUsed: async (kind, value, record) => {
            first = await redeem();
            await store.putUsed(kind, value, record);
          },
        },
      };
      await assert.rejects(signIn(late), isInvalidGrant);
      assert.ok(first, 'the other request got the tokens');
      await assertEnds(first.refresh_token, deps);
    });

    it('ends a grant the client revokes while it refreshes', async () => {
      const signedIn = await signIn();
      const revoke = () =>
        revokeToken(
          deps,
          client,
          parseParams(revokeForm, { token: signedIn.refresh_token })
        );
      await assertEnds(
        signedIn.refresh_token,
        changingAt('before the access token is stored', revoke)
      );
    });

    it('takes back what the token guard trusted a revoked sign-in with', async () => {
      const subject = `${tokenScope(client.id)} ${ana}`;
      const marks = () =>
        t.store.all(
          "SELECT token_id FROM token_marks WHERE reason = 'signed-in'"
        );
      const trusted = () =>
        t.store.get(
          'SELECT allowed_by, allowed_at, first_seen FROM token_sources WHERE token_id = ?',
          [subject]
        );
      const signedIn = await signIn();

      const noted = await marks();
      assert.deepEqual(
        noted.map(row => row.token_id),
        [subject]
      );

      await allowToken(t.store, subject, '203.0.113.9');
      const refreshed = await refresh(signedIn.refresh_token);
      const kept = await trusted();
      assert.equal(kept?.allowed_by, 'cli', 'a refresh keeps it');

      await t.clock.advance(1000);
      await revokeToken(
        deps,
        client,
        parseParams(revokeForm, { token: refreshed.refresh_token })
      );

      const after = await trusted();
      assert.equal(after?.allowed_by, null);
      assert.equal(after?.allowed_at, null);
      assert.equal(Number(after?.first_seen), t.clock.now());
    });

    it('keeps the role when they change but stay an owner', async () => {
      const signedIn = await signIn();
      const refreshed = await refresh(
        signedIn.refresh_token,
        changingAt('before the access token is stored', () =>
          t.services.people.update(ana, { roles: ['owner', 'approver'] })
        )
      );
      assert.equal(refreshed.scope, 'admin');
      const roles = await liveRoles();
      assert.deepEqual(roles, ['admin']);
    });
  });
}
