import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createOAuthStore } from '#api/auth/oauth/store.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { TOKEN_BINDINGS, TOKEN_PLATFORMS } from '../constants.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe('tokens service', () => {
  it('creates a token shown once and verifies it by digest', async () => {
    const created = await t.services.tokens.create({
      label: 'ci',
      role: 'observer',
    });
    assert.match(created.token, /^vsp_t_[0-9a-z]+_[A-Za-z0-9_-]{43}$/);
    const row = await t.store.get(
      'SELECT token_hash FROM api_tokens WHERE id = ?',
      [created.id]
    );
    assert.equal(String(row?.token_hash).length, 64);
    assert.equal(created.token.includes(String(row?.token_hash)), false);
    const verified = await t.services.tokens.verify(created.token);
    assert.deepEqual(verified, {
      id: created.id,
      role: 'observer',
      label: 'ci',
      scope: null,
      expiresAt: null,
    });
    const listed = await t.services.tokens.list();
    assert.equal(
      JSON.stringify(listed).includes(created.token.slice(-43)),
      false
    );
  });

  it('lists the job identified by scope even after revocation', async () => {
    const project = await createProject(t.services);
    const { id, title, state } = await t.services.queue.enqueue(
      { project: project.name, title: 'Build', prompt: 'private' },
      { by: 'a' }
    );
    const token = await t.services.tokens.create({
      label: 'custom',
      role: 'agent',
      scope: `job:${id}`,
    });
    await t.services.tokens.revoke(token.id);
    const listed = await t.services.tokens.list({ includeRevoked: true });
    assert.deepEqual(listed[0].job, { id, title, state });
  });

  it('does not attach a job when the scope has a NUL and a suffix', async () => {
    const project = await createProject(t.services);
    const { id } = await t.services.queue.enqueue(
      { project: project.name, title: 'Build', prompt: 'private' },
      { by: 'a' }
    );
    await t.services.tokens.create({
      label: 'custom',
      role: 'agent',
      scope: `job:${id}\0suffix`,
    });
    const [listed] = await t.services.tokens.list();
    assert.equal(listed.job, undefined);
  });

  it('rejects tampered, unknown, revoked and expired tokens', async () => {
    const created = await t.services.tokens.create({
      label: 'x',
      role: 'agent',
      ttl: 60_000,
      scope: 'job:j_1',
    });
    const tampered = `${created.token.slice(0, -1)}${created.token.endsWith('A') ? 'B' : 'A'}`;
    const results = [];
    for (const token of [
      tampered,
      'vsp_t_unknown_aaaaaaaaaaaaaaaaaaaaaaaa',
      'garbage',
      '',
    ]) {
      const result = await t.services.tokens.verify(token);
      results.push(result);
    }
    assert.deepEqual(results, [null, null, null, null]);
    const scoped = await t.services.tokens.verify(created.token);
    assert.equal(scoped?.scope, 'job:j_1');
    t.clock.advance(60_001);
    const expired = await t.services.tokens.verify(created.token);
    assert.equal(expired, null);

    const other = await t.services.tokens.create({ label: 'y', role: 'admin' });
    await t.services.tokens.revoke(other.id);
    const revoked = await t.services.tokens.verify(other.token);
    assert.equal(revoked, null);
    const active = await t.services.tokens.list();
    assert.equal(active.length, 1);
    const all = await t.services.tokens.list({ includeRevoked: true });
    assert.equal(all.length, 2);
    await assert.rejects(
      t.services.tokens.create({
        label: 'z',
        role: /** @type {any} */ ('root'),
      }),
      {
        code: 'E_INVALID',
      }
    );
  });

  it('revokes by scope and records last use', async () => {
    const job = await t.services.tokens.create({
      label: 'job',
      role: 'agent',
      scope: 'job:j_9',
    });
    await t.services.tokens.verify(job.token);
    const used = await t.services.tokens.get(job.id);
    assert.equal(used.lastUsedAt, t.clock.now());
    const count = await t.services.tokens.revokeScope('job:j_9');
    assert.equal(count, 1);
    const pruned = await t.services.tokens.prune();
    assert.equal(pruned, 1);
  });

  it("drops a node token's cluster binding and platform when the token is pruned", async () => {
    const gone = await t.services.tokens.create({
      label: 'old node',
      role: 'node',
    });
    const kept = await t.services.tokens.create({
      label: 'node',
      role: 'node',
    });
    await t.services.kv.set(TOKEN_BINDINGS, gone.id, 'n_old1');
    await t.services.kv.set(TOKEN_BINDINGS, kept.id, 'n_live1');
    await t.services.kv.set(TOKEN_PLATFORMS, gone.id, 'darwin');
    await t.services.kv.set(TOKEN_PLATFORMS, kept.id, 'linux');
    await t.services.tokens.revoke(gone.id);
    await t.services.tokens.prune();
    const dropped = await t.services.kv.get(TOKEN_BINDINGS, gone.id);
    assert.equal(dropped, undefined);
    const live = await t.services.kv.get(TOKEN_BINDINGS, kept.id);
    assert.equal(live, 'n_live1');
    const droppedPlatform = await t.services.kv.get(TOKEN_PLATFORMS, gone.id);
    assert.equal(droppedPlatform, undefined);
    const livePlatform = await t.services.kv.get(TOKEN_PLATFORMS, kept.id);
    assert.equal(livePlatform, 'linux');
  });
});

for (const driver of DRIVERS) {
  describe(`tokens of people who are no longer owners (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let s;
    /** @type {string} */
    let ana;
    /** @type {string[]} */
    let ended;
    beforeEach(async () => {
      s = await createTestServices({ driver });
      await s.services.people.create({ name: 'Stays', roles: ['owner'] });
      const person = await s.services.people.create({
        name: 'Ana',
        roles: ['owner'],
      });
      ana = person.id;
      ended = [];
      s.events.onRevocation(key => {
        if (key.startsWith('token:')) {
          ended.push(key.slice('token:'.length));
        }
      });
    });
    afterEach(() => s.cleanup());

    /**
     * Creates a token labelled by what it is.
     *
     * @param {any} input - Its role, owner, scope and ttl
     * @returns {Promise<{ id: string, token: string }>} The token
     */
    const make = input =>
      s.services.tokens.create({ label: input.scope ?? input.role, ...input });

    /**
     * Creates several tokens, in order.
     *
     * @param {any[]} inputs - What `make` takes for each
     * @returns {Promise<{ id: string, token: string }[]>} The tokens
     */
    const makeAll = async inputs => {
      const made = [];

      for (const input of inputs) {
        const token = await make(input);
        made.push(token);
      }

      return made;
    };

    /**
     * Which tokens still verify.
     *
     * @param {{ token: string }[]} tokens - The tokens
     * @returns {Promise<boolean[]>} Whether each does
     */
    const alive = async tokens => {
      /** @type {boolean[]} */
      const results = [];

      for (const { token } of tokens) {
        const verified = await s.services.tokens.verify(token);
        results.push(verified !== null);
      }

      return results;
    };

    it('ends every kind of token the person made, and audits each', async () => {
      const theirs = await makeAll([
        { role: 'admin', ownerId: ana },
        { role: 'operator', ownerId: ana, ttl: 60_000 },
        { role: 'observer', ownerId: ana },
        { role: 'orchestrator', ownerId: ana },
        { role: 'agent', ownerId: ana, scope: 'job:j_1' },
        { role: 'node', ownerId: ana },
        { role: 'node', ownerId: ana, scope: 'node:n_unused' },
        { role: 'admin', ownerId: ana, scope: 'node:n_admin' },
        // Made by hand: no grant, so nothing else would end it.
        { role: 'admin', ownerId: ana, scope: 'oauth:oc_1' },
      ]);
      // Expired by then: nothing left to end or audit.
      await make({ role: 'agent', ownerId: ana, ttl: 1000 });
      s.clock.advance(1001);

      await s.services.people.update(ana, { roles: ['member'] });

      const left = await alive(theirs);
      assert.deepEqual(new Set(left), new Set([false]));
      const ids = theirs.map(token => token.id);
      assert.deepEqual(ended.toSorted(), ids.toSorted());
      const audit = await s.services.audit.list({ action: 'token.revoke' });
      assert.deepEqual(
        audit.map(entry => entry.target).toSorted(),
        ids.toSorted()
      );
      const admin = audit.find(entry => entry.target === ids[0]);
      assert.equal(admin?.actor, 'vespiary');
      assert.equal(admin?.via, 'daemon');
      assert.deepEqual(admin?.data, {
        label: 'admin',
        role: 'admin',
        personId: ana,
        reason: 'the person who made it is no longer an owner',
      });
    });

    it('leaves the tokens that are not theirs, OAuth tokens and those of joined machines', async () => {
      const joined = await make({ role: 'node', ownerId: ana });
      await s.services.kv.set(TOKEN_BINDINGS, joined.id, 'n_joined');
      const scoped = await make({
        role: 'node',
        ownerId: ana,
        scope: 'node:n_scoped',
      });
      const stays = await s.services.people.get('Stays');
      const more = await makeAll([
        { role: 'admin', ownerId: stays.id },
        { role: 'admin', ownerId: 'cli' },
        { role: 'admin' },
        { role: 'admin', ownerId: 't_made_with_an_old_token' },
        { role: 'agent', scope: 'job:j_1' },
        { role: 'runner', scope: 'runner:rn_1/1' },
        { role: 'orchestrator', scope: 'orchestrator:main' },
      ]);
      const granted = await make({
        role: 'observer',
        ownerId: ana,
        scope: 'oauth:oc_1',
      });
      const now = s.clock.now();
      await createOAuthStore({
        services: s.services,
        clock: s.clock,
      }).putRefresh('refresh', {
        grantId: 'og_1',
        clientId: 'oc_1',
        role: 'observer',
        resource: 'https://vespiary.example.com/mcp',
        approvedBy: 'web:Ana',
        approvedById: ana,
        createdAt: now,
        expiresAt: now + 60_000,
        accessTokenId: granted.id,
      });
      const others = [joined, scoped, granted, ...more];
      // Using them is also what marks the scoped node token as joined.
      const before = await alive(others);
      assert.deepEqual(new Set(before), new Set([true]));

      await s.services.people.update(ana, { roles: ['member'] });
      const demoted = await alive(others);
      assert.deepEqual(new Set(demoted), new Set([true]));
      const removed = await s.services.people.remove(ana);
      assert.equal(removed.tokens, 0);
      const swept = await s.services.tokens.revokeOrphans();
      assert.equal(swept, 0);

      const after = await alive(others);
      assert.deepEqual(new Set(after), new Set([true]));
      assert.deepEqual(ended, []);
    });

    it('sweeps the tokens of people demoted or removed in the store', async () => {
      const bo = await s.services.people.create({
        name: 'Bo',
        roles: ['owner'],
      });
      const theirs = await makeAll([
        { role: 'admin', ownerId: ana },
        { role: 'observer', ownerId: bo.id },
      ]);
      const none = await s.services.tokens.revokeOrphans();
      assert.equal(none, 0);

      await s.store.run('UPDATE people SET roles = ? WHERE id = ?', [
        JSON.stringify(['member']),
        ana,
      ]);
      await s.store.run('DELETE FROM people WHERE id = ?', [bo.id]);
      const swept = await s.services.tokens.revokeOrphans();

      assert.equal(swept, 2);
      const left = await alive(theirs);
      assert.deepEqual(left, [false, false]);
      assert.deepEqual(
        ended.toSorted(),
        theirs.map(token => token.id).toSorted()
      );
      const again = await s.services.tokens.revokeOrphans();
      assert.equal(again, 0);
    });

    it('makes none for a person who is not an owner, whatever got there first', async () => {
      const mo = await s.services.people.create({ name: 'Mo' });
      for (const ownerId of [mo.id, 'pe_gone']) {
        await assert.rejects(make({ role: 'admin', ownerId }), {
          code: 'E_FORBIDDEN',
          message: /only an owner/,
        });
      }

      /**
       * Starts ten tokens for Ana at once.
       *
       * @returns {Promise<{ id: string, token: string }>[]} The requests
       */
      const burst = () =>
        Array.from({ length: 10 }, () => make({ role: 'admin', ownerId: ana }));
      const early = burst();
      const demotion = s.services.people.update(ana, { roles: ['member'] });
      const settled = await Promise.allSettled([...early, ...burst()]);
      await demotion;

      const made = settled.flatMap(result =>
        result.status === 'fulfilled' ? [result.value] : []
      );
      const left = await alive(made);
      assert.ok(!left.includes(true));
      const listed = await s.services.tokens.list();
      assert.deepEqual(listed, []);
    });

    it('lists who made each token', async () => {
      await make({ role: 'admin', ownerId: ana });
      await make({ role: 'operator', ownerId: 'cli' });
      await make({ role: 'observer' });
      await make({ role: 'agent', ownerId: 't_made_with_an_old_token' });

      const listed = await s.services.tokens.list();

      assert.deepEqual(
        Object.fromEntries(listed.map(token => [token.role, token.createdBy])),
        { admin: 'Ana', operator: 'cli', observer: null, agent: null }
      );
    });
  });
}
