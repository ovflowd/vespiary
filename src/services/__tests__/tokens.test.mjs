import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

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
