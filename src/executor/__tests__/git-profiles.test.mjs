import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import { generateSshKey, keyTools } from '#git/keys.mjs';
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

import { keyBlob, sshsigKey } from '../git-access.mjs';

/** @import { Services } from '#services/types.d.ts' */

/**
 * A stand-in for the daemon's `POST /api/v1/git/sign`: checks the job token
 * and signs with the job's profile key.
 *
 * @param {Services} services - The services
 * @returns {Promise<{ url: string, close: () => Promise<void>, calls: string[] }>}
 * The server's URL, how to stop it and the jobs it signed for
 */
const signServer = async services => {
  /** @type {string[]} */
  const calls = [];
  const server = createServer(async (request, response) => {
    const raw = await buffer(request);
    const body = JSON.parse(raw.toString());
    const bearer = String(request.headers.authorization).slice(
      'Bearer '.length
    );
    const token = await services.tokens.verify(bearer);
    const jobId = token?.scope?.slice('job:'.length) ?? '';
    calls.push(jobId);
    const result = await signForJob(
      { services },
      { jobId, format: body.format, data: Buffer.from(body.data, 'base64') }
    );
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );

  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
};

describe('git profiles in jobs', () => {
  it("commits as the project's profile and signs with the key the daemon holds", async t => {
    const h = await createExecutorHarness({
      agentEnv: { FAKE_AGENT_COMMIT: "agent's own commit" },
    });
    const source = await createSourceRepo();
    h.track(source);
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
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const { home } = h.paths;
    /** @param {string} name - Whose signer
     * @returns A running signer with a key of its own */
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
    const settings = /** @type {any} */ ({
      get: async () => ({ signing: { ...signing, socket: primary.socket } }),
    });
    const api = await signServer({ ...h.services, settings });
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
    const reviewedBase = git(source, ['rev-parse', 'HEAD']);
    git(source, ['switch', '-qc', 'topic']);
    await writeFile(join(source, 'reviewed'), 'reviewed');
    git(source, ['add', 'reviewed']);
    git(source, ['commit', '-qm', 'topic']);
    const mergeHead = git(source, ['rev-parse', 'HEAD']);
    git(source, ['switch', '-q', 'main']);
    git(source, ['commit', '--allow-empty', '-qm', 'moved']);
    await h.services.projects.create({
      name: 'signed',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
    });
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
      return job.id;
    };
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
    assert.deepEqual([...new Set(api.calls)], [required]);
  });
});
