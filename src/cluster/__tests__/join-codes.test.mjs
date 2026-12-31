import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { TOKEN_BINDINGS } from '#services/constants.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';

import { createClusterModule } from '../index.mjs';
import { prepareJoin } from '../join.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { JoinInfo } from '../types.d.ts' */
/** @import { ApiToken } from '../../services/token-models.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */
/** @import { NodeCapability } from '../../services/models.d.ts' */

const HOUR_MS = 3_600_000;
const SWAP = '/api/v1/cluster/node-token';

/**
 * @param {Promise<unknown>} call - A call with a token that ended
 * @returns {Promise<void>} Settles once the call is refused.
 */
const refusesToken = call =>
  assert.rejects(call, { code: 'E_UNAUTHENTICATED' });

/**
 * @param {string} nodeId - The machine's node id
 * @param {Partial<JoinInfo>} [more] - What else it reports
 * @returns {{ nameFromHost?: boolean; labels?: string[]; capacity?: number | null; address?: string | null; platform?: string | null; capabilities?: NodeCapability[] | null; nodeId: string; name: string; version: string; }} The join body of the node.
 */
const machine = (nodeId, more) => ({
  nodeId,
  name: nodeId,
  version: VERSION,
  ...more,
});

describe('the code `nodes add` gives out', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {string[]} */
  const logged = [];

  before(async () => {
    primary = await startTestDaemon({
      modules: [createClusterModule()],
      log: createLogger({
        level: 'trace',
        destination: { write: line => logged.push(line) },
      }),
    });
  });

  after(() => primary.stop());

  /**
   * Runs `nodes add` over the socket.
   *
   * @param {Record<string, unknown>} [body] - Its options
   * @returns {Promise<{ id: string, token: string, expiresAt: number }>} The
   * code
   */
  const addNode = async (body = {}) => {
    const response = await primary.adminFetch('/api/v1/nodes/join-tokens', {
      method: 'POST',
      body,
    });
    const created = await expectJson(response, 201);

    return created.token;
  };

  /**
   * What `init --join` does with a code.
   *
   * @param {string} token - The code
   * @param {typeof fetch} [doFetch] - The fetch to use
   * @returns {Promise<string>} The token it writes to the machine's config
   */
  const init = async (token, doFetch) => {
    const plan = await prepareJoin({
      url: primary.url,
      token,
      fetch: doFetch,
    });

    return plan.cluster.nodeToken;
  };

  /**
   * @param {string} token - What the machine's config holds
   * @returns {RemoteQueueClient} A queue client using the token.
   */
  const daemon = token =>
    createRemoteQueueClient({ primaryUrl: primary.url, token });

  /**
   * @param {string} token - Any token
   * @returns {Promise<Response>} The response to the swap.
   */
  const swap = token =>
    primary.httpFetch(SWAP, {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

  /**
   * @param {string} token - A code or node token
   * @returns {Promise<ApiToken>} The stored token.
   */
  const stored = async token => {
    const id = token.split('_').slice(1, 3).join('_');
    const row = await primary.services.tokens.get(id);

    return row;
  };

  it('opens nothing once its machine joined, and lets no second machine in', async () => {
    const code = await addNode({ name: 'gpu-box' });
    assert.ok(Math.abs(code.expiresAt - Date.now() - 24 * HOUR_MS) < 60_000);

    // `init` ran again before the daemon joined. That daemon still has the
    // first token: were it let in, the one now in the config would end.
    const replaced = await init(code.token);
    const token = await init(code.token);
    assert.equal(new Set([code.token, replaced, token]).size, 3);
    await refusesToken(daemon(replaced).join(machine('n_codebox')));

    const joined = await daemon(token).join(machine('n_codebox'));
    assert.equal(joined.node.id, 'n_codebox');

    await assert.rejects(init(code.token), {
      code: 'E_UNAUTHENTICATED',
      message: /vespiary nodes add/,
    });
    await refusesToken(daemon(code.token).info());
    await refusesToken(daemon(code.token).join(machine('n_codethief')));
    const beat = await daemon(token).nodeHeartbeat();
    assert.equal(beat.draining, false);
    const again = await daemon(token).join(machine('n_codebox'));
    assert.equal(again.node.id, 'n_codebox', 'a restart joins as before');
    const own = await stored(token);
    assert.deepEqual([own.label, own.expiresAt], ['gpu-box', null]);

    // `init --join` again with the token the machine has keeps it.
    const kept = await init(token);
    assert.equal(kept, token);
  });

  it('works again when the answer with the new token was lost', async () => {
    const code = await addNode();
    let lost = 0;
    /** @type {typeof fetch} */
    const dropping = async (url, options) => {
      const response = await fetch(url, options);

      if (String(url).endsWith(SWAP)) {
        lost += 1;
        await response.body?.cancel();
        throw new TypeError('socket hang up');
      }

      return response;
    };

    await assert.rejects(init(code.token, dropping), { code: 'E_UNAVAILABLE' });
    assert.equal(lost, 1);
    const token = await init(code.token);
    const joined = await daemon(token).join(machine('n_codelost'));

    assert.equal(joined.node.id, 'n_codelost');
  });

  it('is not used up by a join the primary refuses', async () => {
    const old = await addNode();
    await daemon(old.token).join(machine('n_codeagain'));
    const code = await addNode();
    const token = await init(code.token);
    await assert.rejects(daemon(token).join(machine('n_codeagain')), {
      code: 'E_CONFLICT',
      message: /belongs to another node token/,
    });

    await primary.services.tokens.revoke(old.id);
    const joined = await daemon(token).join(machine('n_codeagain'));

    assert.equal(joined.node.id, 'n_codeagain');
  });

  it('ends at the next join when an older member took the first one', async () => {
    const code = await addNode();
    const token = await init(code.token);
    const { id } = await stored(token);
    // All that a member without join codes does with the token.
    await primary.services.kv.set(TOKEN_BINDINGS, id, 'n_codemixed');

    await daemon(token).join(machine('n_codemixed'));

    const { expiresAt } = await stored(token);
    assert.equal(expiresAt, null);
    await refusesToken(daemon(code.token).info());
  });

  it('is the token of a node whose CLI does not swap it', async () => {
    const code = await addNode();
    await daemon(code.token).join(machine('n_codeold', { platform: 'darwin' }));

    const own = await stored(code.token);
    assert.equal(own.expiresAt, null, 'the 24 hours are over');
    const again = await daemon(code.token).join(machine('n_codeold'));
    assert.equal(again.node.id, 'n_codeold');
    await assert.rejects(daemon(code.token).join(machine('n_codethief')), {
      code: 'E_CONFLICT',
    });

    // A job on that Mac can read it: it must not get a token without the
    // node and platform this one is held to.
    const kept = await init(code.token);
    assert.equal(kept, code.token);
    const response = await swap(code.token);
    const answer = await expectJson(response, 200);
    assert.deepEqual(answer, { token: null });
  });

  it('stays the token with a primary that does not swap', async () => {
    const code = await addNode();
    /** @type {string[]} */
    const called = [];
    /** @type {typeof fetch} */
    const older = async (url, options) => {
      called.push(new URL(String(url)).pathname);
      const response = await fetch(url, options);
      /** @type {any} */
      const { features: _, ...info } = await response.json();

      return Response.json(info);
    };

    const token = await init(code.token, older);

    assert.equal(token, code.token);
    assert.deepEqual(called, ['/api/v1/cluster/info']);
  });

  it('is only for node tokens, and ends with the node', async () => {
    const { token: observer } = await primary.services.tokens.create({
      label: 'watch',
      role: 'observer',
    });
    const refused = await swap(observer);
    assert.equal(refused.status, 403);

    const code = await addNode();
    const token = await init(code.token);
    await daemon(token).join(machine('n_codegone'));
    const removed = await primary.adminFetch('/api/v1/nodes/n_codegone', {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
    await refusesToken(daemon(token).join(machine('n_codegone')));
  });

  it('is in no log line and no audit entry, and neither is the new token', async () => {
    const code = await addNode({ name: 'quiet' });
    const token = await init(code.token);
    await daemon(token).join(machine('n_codequiet'));

    const audits = await primary.services.audit.list({ limit: 1000 });
    const swapped = audits.find(
      entry =>
        entry.action === 'token.create' && token.includes(String(entry.target))
    );
    assert.deepEqual(swapped?.data, {
      label: 'quiet',
      role: 'node',
      code: code.id,
      address: '127.0.0.1',
    });
    const ended = audits.find(
      entry => entry.action === 'token.revoke' && entry.target === code.id
    );
    assert.match(String(ended?.data?.reason), /join code was used/);

    const written = JSON.stringify(audits) + logged.join('');
    assert.ok(logged.length > 0);
    for (const secret of [code.token, token]) {
      assert.ok(!written.includes(secret.split('_').slice(3).join('_')));
    }
  });
});
