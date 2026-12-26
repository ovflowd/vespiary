import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { getRemoteQueue } from '#cluster/queue.mjs';
import { notFound, unavailable } from '#core/errors.mjs';
import { generateSshKey, keyTools, signSsh } from '#git/keys.mjs';
import { SIGNATURE_PREFIX } from '#security/constants.mjs';
import { ensureSigningKey } from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import { socketPath } from '#test/socket.mjs';

import { createGitGrants } from '../git-access/grants.mjs';
import {
  agentSigning,
  commitSigner,
  grantSigningConfig,
  UNSIGNED,
} from '../git-access/signing.mjs';
import { sshsigKey } from '../sshsig.mjs';

/** @import { GitConfigPair } from '../workspace-types.d.ts' */

/**
 * A satellite's module context whose remote queue client the test drives.
 *
 * @returns {{ ctx: any, remote: any }} The context and its client
 */
const satellite = () => {
  const ctx = /** @type {any} */ ({
    config: {
      cluster: {
        mode: 'satellite',
        primaryUrl: 'http://127.0.0.1:9',
        nodeToken: 'vsp_node_x',
        transport: 'https',
      },
    },
    log: { child: () => ({ warn() {} }) },
    services: {},
  });

  return { ctx, remote: /** @type {any} */ (getRemoteQueue(ctx)) };
};

const item = /** @type {any} */ ({
  id: 'j_1',
  token: 'lease',
  state: { job: { projectId: 'p_1', mode: 'rw' } },
});

it('keeps the drafts of an agent unsigned where Vespiary signs, whatever Git config the user has', async () => {
  const runtime = /** @type {any} */ ({});
  const legacy = { enabled: false, socket: '/run/sign.sock', publicKey: null };
  const profile = { name: 'Bot', email: 'bot@example.com' };
  const signing = { kind: 'ssh', publicKey: 'ssh-ed25519 AA', keyId: null };
  const noted = /** @type {any} */ ({
    state: {
      job: {
        mode: 'rw',
        leaseNode: 'n1',
        metadata: { finalCommits: { node: 'n1' } },
      },
    },
  });
  /** @param {object} grant - What the profile does
   * @param {object} [settings] - `executor.signing`
   * @returns {Promise<GitConfigPair[] | null>} The Git settings of the job, or null.
   */
  const config = (grant, settings) =>
    agentSigning(runtime, noted, /** @type {any} */ (grant), {
      ...legacy,
      ...settings,
    });
  const held = await config({ identity: profile, signing });
  assert.equal(held, UNSIGNED);
  const node = { enabled: true, publicKey: 'ssh-ed25519 AA' };
  const own = await config({ identity: null, signing: null }, node);
  assert.equal(own, UNSIGNED);
  // A profile that does not sign leaves the user's own Git config alone.
  const none = await config({ identity: profile, signing: null }, node);
  assert.equal(none, null);
});

it('does not try again to sign when the program for it is missing', async () => {
  let calls = 0;
  const runtime = /** @type {any} */ ({
    git: {
      sign: async () => {
        calls += 1;
        throw unavailable('key tool is not installed on this node');
      },
    },
    timings: { retryMs: 1 },
    log: { warn() {} },
  });
  const grant = /** @type {any} */ ({
    identity: { name: 'Bot', email: 'bot@example.com' },
    signing: { kind: 'ssh', publicKey: 'ssh-ed25519 AA', keyId: null },
  });
  const legacy = { enabled: false, socket: '/run/sign.sock', publicKey: null };
  const sign = await commitSigner(runtime, item, grant, legacy);
  assert.ok(sign);
  await assert.rejects(sign(Buffer.from('tree 0\n')), /not installed/);
  assert.equal(calls, 1);
});

it('asks the signer again when it is away or too busy for a moment', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-signer-busy-'));
  const socket = socketPath(dir, 'sign.sock');
  let calls = 0;
  const signer = createServer({ allowHalfOpen: true }, client => {
    calls += 1;
    client.resume();
    // Above its limit, it closes a connection without an answer.
    client.end(calls === 1 ? '' : SIGNATURE_PREFIX);
  });
  t.after(async () => {
    signer.close();
    await rm(dir, { recursive: true, force: true });
  });
  const runtime = /** @type {any} */ ({
    timings: { retryMs: 1 },
    log: {
      /** It is back once the first request has failed. */
      warn() {
        if (!signer.listening) {
          signer.listen(socket);
        }
      },
    },
  });
  const grant = /** @type {any} */ ({ identity: null, signing: null });
  const legacy = { enabled: true, socket, publicKey: 'ssh-ed25519 AA' };
  const sign = await commitSigner(runtime, item, grant, legacy);
  assert.ok(sign);
  const signature = await sign(Buffer.from('tree 0\n'));
  assert.equal(signature, SIGNATURE_PREFIX);
  assert.equal(calls, 2);
});

describe('satellite git grants', () => {
  it("keeps an older primary's satellite on its own settings without calling it", async () => {
    const { ctx, remote } = satellite();
    let called = 0;
    remote.gitGrant = async () => {
      called++;
      throw notFound('no route for POST /api/v1/cluster/git/grant');
    };
    remote.gitRelease = remote.gitGrant;
    remote.supports = () => false;
    const grants = createGitGrants(ctx);
    const grant = await grants.grant(item, 'job');
    assert.deepEqual(grant, {
      identity: null,
      signing: null,
      transport: null,
      tools: null,
      notes: [],
    });
    await grants.release(item);
    assert.equal(called, 0);
  });

  it('fails the job when a primary that serves grants refuses one', async () => {
    const { ctx, remote } = satellite();
    remote.supports = () => true;
    remote.gitGrant = async () => {
      throw notFound('project p_1 not found');
    };
    remote.gitRelease = remote.gitGrant;
    const grants = createGitGrants(ctx);
    await assert.rejects(grants.grant(item, 'job'), {
      code: 'E_NOT_FOUND',
    });
    await assert.rejects(grants.release(item), { code: 'E_NOT_FOUND' });
  });

  it('asks the primary before it has answered a join', async () => {
    const { ctx, remote } = satellite();
    assert.equal(remote.supports('git-grants'), null);
    remote.gitGrant = async () => ({
      identity: { name: 'Bot', email: 'bot@example.com' },
      signing: null,
      transport: null,
      tools: null,
      notes: [],
    });
    const grants = createGitGrants(ctx);
    const grant = await grants.grant(item, 'push');
    assert.equal(grant.identity?.email, 'bot@example.com');
  });
});

describe('signer key check', () => {
  it('reads the public key an SSH signature was made with', async () => {
    const tools = keyTools();
    const pair = await generateSshKey(tools, 'bot@example.com');
    const signed = await signSsh(tools, {
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      data: Buffer.from('tree 0\n'),
    });
    assert.equal(sshsigKey(signed.signature), pair.publicKey.split(' ')[1]);
    assert.equal(sshsigKey('not a signature'), null);
    assert.equal(sshsigKey(Buffer.from('SSHSIG').toString('base64')), null);
  });

  it("warns when this node's signer holds another key than the profile", async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vsp-signer-check-'));
    const key = await ensureSigningKey({
      keyDir: join(dir, 'keys'),
      comment: 'node key',
    });
    const socket = socketPath(dir, 'run', 'sign.sock');
    const signer = await serveSigner({ socket, keyFile: key.keyFile });
    t.after(async () => {
      await signer.close();
      await rm(dir, { recursive: true, force: true });
    });
    /** @type {unknown[]} */
    const warned = [];
    const runtime = /** @type {any} */ ({
      paths: { home: dir },
      isolated: false,
      ctx: {
        log: { warn: (/** @type {unknown} */ data) => warned.push(data) },
      },
    });
    const other = await generateSshKey(keyTools(), 'primary key');
    /**
     * A grant whose profile signs through the signer with a key.
     *
     * @param {string} publicKey - The profile's key
     * @returns {any} The grant
     */
    const grant = publicKey => ({
      identity: { name: 'Bot', email: 'bot@example.com' },
      signing: { kind: 'signer', publicKey, keyId: null, socket },
      transport: null,
      tools: null,
      notes: [],
    });
    const legacy = { enabled: false, socket, publicKey: null };

    const same = await grantSigningConfig(
      runtime,
      grant(key.publicKey),
      legacy
    );
    assert.ok(same);
    assert.equal(warned.length, 0);
    const mismatched = await grantSigningConfig(
      runtime,
      grant(other.publicKey),
      legacy
    );
    assert.ok(mismatched, 'still signs: the check only warns');
    assert.equal(warned.length, 1);
  });
});
