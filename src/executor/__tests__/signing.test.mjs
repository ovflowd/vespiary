import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ensureSigningKey } from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { socketPath } from '#test/socket.mjs';

describe('signed commits', () => {
  it("signs the agent's commits and the end-of-job commit through the signer", async t => {
    const keys = await mkdtemp(join(tmpdir(), 'vsp-keys-'));
    const key = await ensureSigningKey({
      keyDir: join(keys, 'keys'),
      comment: 'vespiary test',
    });
    const socket = socketPath(keys, 'run', 'sign.sock');
    const signer = await serveSigner({ socket, keyFile: key.keyFile });
    const h = await createExecutorHarness({
      agentEnv: { FAKE_AGENT_COMMIT: "agent's own commit" },
    });
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await signer.close();
      await h.cleanup();
      await rm(keys, { recursive: true, force: true });
    });
    await h.services.settings.update('executor', {
      signing: { enabled: true, socket, publicKey: key.publicKey },
    });
    await h.services.projects.create({
      name: 'signed',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
      setupCommand: 'echo generated > setup-output.txt',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'signed',
        title: 'Signed change',
        prompt: 'Change something.',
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
    assert.equal(done.metadata.committed, true);
    const branch = `vespiary/${job.id}`;
    assert.equal(
      done.metadata.diffStat,
      git(source, ['diff', '--shortstat', 'main', branch]).trim()
    );
    assert.equal(git(source, ['rev-list', '--count', `main..${branch}`]), '2');
    for (const ref of [branch, `${branch}~1`]) {
      assert.match(
        git(source, ['cat-file', 'commit', ref]),
        /^gpgsig -----BEGIN SSH SIGNATURE-----/m,
        ref
      );
    }
    assert.equal(
      git(source, ['log', '-1', '--format=%s', `${branch}~1`]),
      "agent's own commit"
    );
  });
});
