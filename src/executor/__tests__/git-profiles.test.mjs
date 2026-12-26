/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { Executor } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import { generateSshKey, keyTools } from '#git/keys.mjs';
import { planCandidate } from '#git/queue/candidate-history.mjs';
import {
  LENDING,
  recordCandidate,
  REFUSED,
} from '#git/queue/candidate-jobs.mjs';
import { trainKey } from '#git/queue/lease.mjs';
import { readLane } from '#git/queue/state.mjs';
import { signForJob } from '#git/signing.mjs';
import { ensureSigningKey } from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { socketPath } from '#test/socket.mjs';

import { keyBlob, sshsigKey } from '../sshsig.mjs';

/** @import {AddressInfo} from 'node:net' */
/** @import { Job, Services } from '#services/types.d.ts' */

/**
 * A stand-in for the daemon's `POST /api/v1/git/sign`: checks the job token
 * and signs with the job's profile key. Like the route, it passes on the token
 * of the lease if the request has one.
 *
 * @param {Services} services - The services
 * @param {{ now: () => number }} [clock] - The clock the leases run on
 * @returns {Promise<{ url: string, close: () => Promise<void>, calls: string[], leases: string[] }>}
 * The server's URL, how to stop it, the jobs it was asked to sign for and the
 * ones whose request proved a lease
 */
const signServer = async (services, clock) => {
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const leases = [];
  const server = createServer(async (request, response) => {
    const raw = await buffer(request);
    const body = JSON.parse(raw.toString());
    const bearer = String(request.headers.authorization).slice(
      'Bearer '.length
    );
    const token = await services.tokens.verify(bearer);
    const jobId = token?.scope?.slice('job:'.length) ?? '';
    calls.push(jobId);
    if (body.leaseToken) {
      leases.push(jobId);
    }
    const result = await signForJob(
      { services, clock },
      {
        jobId,
        format: body.format,
        data: Buffer.from(body.data, 'base64'),
        leaseToken: body.leaseToken,
      }
    );
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = /** @type {AddressInfo} */ (server.address());

  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    leases,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
};

/** @import {TestContext} from 'node:test' */
/** Install distinct primary and node signers so a wrong key is observable.
 * @param {TestContext} t - Owns both servers and the executor
 * @returns {Promise<{ h: ExecutorHarness; source: string; primary: { close: () => Promise<void>; publicKey: string; socket: string; [Symbol.asyncDispose](): PromiseLike<void>; }; node: { close: () => Promise<void>; publicKey: string; socket: string; [Symbol.asyncDispose](): PromiseLike<void>; }; api: { url: string; close: () => Promise<void>; calls: string[]; leases: string[]; }; executor: Executor; }>}
 */
const signingCluster = async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  // Only a satellite signs its own commits, and asks the primary for it.
  const { queue, nodes } = h.services;
  await nodes.register({
    id: h.nodeId,
    name: 'sat',
    role: 'satellite',
    version: '1',
  });
  const { lease } = queue;
  queue.lease = request => lease({ ...request, noFileProjects: true });
  const { home } = h.paths;
  /** @param {string} name - Whose signer
   * @returns {Promise<{ [Symbol.asyncDispose](): PromiseLike<void>; close: () => Promise<void>; publicKey: string; socket: string; }>} A running signer with a key of its own */
  const signer = async name => {
    const key = await ensureSigningKey({
      keyDir: join(home, name),
      comment: name,
    });
    const socket = socketPath(home, name, 'sign.sock');
    const server = await serveSigner({ socket, keyFile: key.keyFile });
    return { ...server, publicKey: key.publicKey, socket };
  };
  const primary = await signer('primary');
  const node = await signer('node');
  await h.services.settings.update('executor', {
    signing: { socket: node.socket },
  });
  const { signing } = await h.services.settings.get('executor');
  // The primary reads its own signer, and everything else as this node.
  const settings = /** @type {any} */ ({
    get: async (/** @type {any} */ section) =>
      section === 'executor'
        ? { signing: { ...signing, socket: primary.socket } }
        : h.services.settings.get(section),
  });
  const api = await signServer({ ...h.services, settings }, h.ctx.clock);
  const executor = h.executor({ apiUrl: api.url });
  t.after(async () => {
    await executor.stop();
    await api.close();
    await primary.close();
    await node.close();
    await h.cleanup();
  });
  await h.services.git.createProfile({
    name: 'bot',
    userName: 'Release Bot',
    userEmail: 'bot@example.com',
    signing: 'signer',
    publicKey: primary.publicKey,
    isDefault: true,
  });
  return { h, source, primary, node, api, executor };
};

/** Move main after review and record the candidate as the merge queue does.
 * @param {Awaited<ReturnType<typeof signingCluster>>} cluster - Signing nodes
 * @returns {Promise<(requireSignature: boolean) => Promise<string>>}
 */
const prepareIntegration = async ({ h, source }) => {
  const reviewedBase = git(source, ['rev-parse', 'HEAD']);
  git(source, ['switch', '-qc', 'topic']);
  await writeFile(join(source, 'reviewed'), 'reviewed');
  git(source, ['add', 'reviewed']);
  git(source, ['commit', '-qm', 'topic']);
  const mergeHead = git(source, ['rev-parse', 'HEAD']);
  git(source, ['switch', '-q', 'main']);
  git(source, ['commit', '--allow-empty', '-qm', 'moved']);
  const base = git(source, ['rev-parse', 'HEAD']);
  const project = await h.services.projects.create({
    name: 'signed',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    providerOverrides: {
      mergeQueue: { enabled: true, baseBranches: ['main'] },
    },
  });
  // What this node joined the cluster with.
  await h.services.tokens.create({
    label: 'node',
    role: 'node',
    scope: `node:${h.ctx.nodeId}`,
  });
  const { kv } = h.services;
  /** What the merge queue records before any node can take the job: the
   * entry that waits for it, and the commit it worked out itself.
   * @param {Job} job - The queued candidate job */
  const plan = async job => {
    const range = { base, head: mergeHead, fork: reviewedBase };
    const planned = await planCandidate(
      { cwd: source, env: { PATH: process.env.PATH ?? '' } },
      { ...range, method: 'squash', replays: true, title: 'topic' }
    );
    assert.equal(planned?.commits.length, 1);
    const lane = await readLane(h.ctx, project, 'main');
    const entry = { id: 'j_reviewed', head: mergeHead, state: 'rebasing' };
    lane.entries.push(/** @type {any} */ (entry));
    await kv.set('merge.queue', lane.key, lane);
    const train = trainKey(project.source, 'main', entry.id);
    await kv.set('merge.train', train, job.id);
    const slot = { entry: entry.id, target: 'main', train };
    await recordCandidate(h.ctx, job, { plan: planned }, slot);
  };
  /** @param {boolean} requireSignature - What the merge queue asks for
   * @returns {Promise<string>} Id of the integration */
  const integrate = async requireSignature => {
    const job = await h.services.queue.enqueue(
      {
        project: 'signed',
        title: 'Integrate',
        prompt: 'Integrate',
        mode: 'rw',
        baseRef: 'main',
        provider: 'claude',
        metadata: {
          deterministic: true,
          requireSignature,
          replayChange: true,
          mergeHead,
          reviewedBase,
          mergeMethod: 'squash',
          mergeMessage: 'topic',
        },
      },
      { by: 'merge-queue' }
    );
    if (requireSignature) {
      await plan(job);
    }
    return job.id;
  };
  return integrate;
};
describe('git profiles in jobs', () => {
  it('signs every commit of a job leased before 0.2 through the API', async t => {
    const h = await createExecutorHarness({
      agentEnv: { FAKE_AGENT_COMMIT: "agent's own commit" },
    });
    const source = await createSourceRepo();
    h.track(source);
    const { queue, nodes } = h.services;
    await nodes.register({
      id: h.nodeId,
      name: 'sat',
      role: 'satellite',
      version: '1',
    });
    const { lease } = queue;
    queue.lease = request => lease({ ...request, noFileProjects: true });
    const signer = await signServer(h.services);
    const executor = h.executor({ apiUrl: signer.url });
    t.after(async () => {
      await executor.stop();
      await signer.close();
      await h.cleanup();
    });
    const key = await generateSshKey(keyTools(), 'bot@example.com');
    await h.services.git.createProfile({
      name: 'bot',
      userName: 'Release Bot',
      userEmail: 'bot@example.com',
      signing: 'ssh',
      secret: key.privateKey,
      publicKey: key.publicKey,
      isDefault: true,
    });
    await h.services.projects.create({
      name: 'profiled',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
      setupCommand: 'echo generated > setup-output.txt',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'profiled',
        title: 'Profiled change',
        prompt: 'Change it.',
        provider: 'claude',
      },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.gitError, null);
    const branch = `vespiary/${job.id}`;
    for (const ref of [branch, `${branch}~1`]) {
      assert.match(
        git(source, ['cat-file', 'commit', ref]),
        /^gpgsig -----BEGIN SSH SIGNATURE-----/m,
        ref
      );
    }

    // The fake agent names its own author; the executor's commit is the
    // profile's.
    assert.equal(
      git(source, ['log', '-1', '--format=%an <%ae>', branch]),
      'Release Bot <bot@example.com>'
    );

    assert.deepEqual(signer.calls, [job.id, job.id]);
    const tokens = await h.services.tokens.list();
    assert.ok(
      tokens
        .filter(token => token.label === `job ${job.id} commit`)
        .every(token => token.revoked),
      'the end-of-job commit token is revoked'
    );
  });

  it("signs a candidate with the project's key on a node with another one", async t => {
    const cluster = await signingCluster(t);
    const { h, source, primary, node, api, executor } = cluster;
    const integrate = await prepareIntegration(cluster);
    const { kv } = h.services;
    const required = await integrate(true);
    const optional = await integrate(false);
    await executor.start();
    for (const { id, publicKey } of [
      { id: required, publicKey: primary.publicKey },
      // The primary's signer may hold any key then, so nobody asks it.
      { id: optional, publicKey: node.publicKey },
    ]) {
      const done = await waitForState(h.services, id, [
        'succeeded',
        'failed',
        'parked',
      ]);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      assert.equal(done.resultSummary, 'INTEGRATED', done.metadata.gitError);
      const commit = git(source, ['cat-file', 'commit', done.metadata.commit]);
      const signature = commit
        .split('\n\n', 1)[0]
        .split('gpgsig ')[1]
        .replaceAll('\n ', '\n');
      assert.equal(sshsigKey(signature), keyBlob(publicKey));
    }
    assert.deepEqual(api.calls, [required], 'one request, for the candidate');
    assert.deepEqual(api.leases, [required], 'which proved the lease');
    // The primary signed the one commit it had prepared, and knows it.
    const { metadata } = await h.services.jobs.get(required);
    const lending = await kv.get(LENDING, required);
    assert.equal(lending.next, 1);
    assert.equal(lending.below, metadata.commit);
    const rows = await h.services.audit.list({ action: 'git.sign' });
    assert.deepEqual(
      rows.map(row => [row.data?.jobId, row.data?.commit, row.data?.node]),
      [[required, metadata.commit, h.ctx.nodeId]]
    );
    const refused = await kv.keys(REFUSED);
    assert.deepEqual(refused, [], 'nothing was refused on the way');
  });
});
