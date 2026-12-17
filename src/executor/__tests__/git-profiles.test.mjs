import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import { generateSshKey, keyTools } from '#git/keys.mjs';
import { signForJob } from '#git/signing.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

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
});
