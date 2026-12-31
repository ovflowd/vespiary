import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { probeReviewSandbox } from '#executor/sandbox-probe.mjs';
import { ROOT, readText } from '#test/repo.mjs';
import { socketPath } from '#test/socket.mjs';

import { fakeBin, tempDir } from '../../__tests__/fixtures/cli.mjs';
import { sandboxCheck } from '../sandbox.mjs';

/** @import { Server } from 'node:net' */

const UID_MAP = 'bwrap: setting up uid map: Permission denied';
const codex = { swarm: { provider: 'codex' } };
const claude = { swarm: { provider: 'claude' } };

/**
 * A bootstrap config with only what the check reads.
 * @param {string | null} agentUser
 * @param {string} [agentSocket]
 * @returns {any}
 */
const config = (agentUser, agentSocket = '/nonexistent/launch.sock') =>
  /** @type {any} */ ({ executor: { agentUser, agentSocket } });

/**
 * An agent launcher that answers every request with `reply`.
 * @param {string} path
 * @param {object} reply
 * @returns {Promise<Server>}
 */
async function fakeLauncher(path, reply) {
  const server = createServer(socket => {
    socket.once('data', () => socket.end(`${JSON.stringify(reply)}\n`));
  });
  server.listen(path);
  await once(server, 'listening');
  return server;
}

describe('doctor: Codex sandbox', () => {
  /** @type {Awaited<ReturnType<typeof tempDir>>} */
  let temp;
  /** @type {Record<string, string>} */
  const path = {};

  before(async () => {
    temp = await tempDir();
    path.ok = await fakeBin(join(temp.dir, 'ok'), { bwrap: 'exit 0' });
    path.denied = await fakeBin(join(temp.dir, 'denied'), {
      bwrap: `echo '${UID_MAP}' >&2; exit 1`,
    });
    path.odd = await fakeBin(join(temp.dir, 'odd'), { bwrap: 'exit 3' });
    path.none = await fakeBin(join(temp.dir, 'none'), {});
  });
  after(() => temp.cleanup());

  it('skips other platforms', async () => {
    const check = await sandboxCheck({
      config: null,
      settings: codex,
      env: { PATH: path.ok },
      platform: 'darwin',
    });
    assert.equal(check.status, 'skip');
  });

  it('runs bwrap as this user when jobs do', async () => {
    const check = await sandboxCheck({
      config: config(null),
      settings: codex,
      env: { PATH: path.ok },
      platform: 'linux',
    });
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /this user/);
  });

  for (const where of ['this user', 'the agent launcher']) {
    it(`warns about the empty proc fallback through ${where}`, async t => {
      const bin = await fakeBin(join(temp.dir, 'no-proc'), {
        bwrap: `case "$*" in
  *"--proc /proc"*) echo 'Cannot mount proc on /proc' >&2; exit 1 ;;
  *"--tmpfs /proc --remount-ro /proc"*|*"/bin/true") exit 0 ;;
  *) exit 2 ;;
esac`,
      });
      const env = { PATH: bin };
      let bootstrap = config(null);
      if (where === 'the agent launcher') {
        const sandbox = await probeReviewSandbox(env);
        const socket = socketPath(temp.dir, 'empty-proc.sock');
        const server = await fakeLauncher(socket, {
          pid: 4242,
          startTime: null,
          uid: 1002,
          sandbox,
        });
        t.after(() => server.close());
        bootstrap = config('vespiary-agent', socket);
      }

      const check = await sandboxCheck({
        config: bootstrap,
        settings: codex,
        env,
        platform: 'linux',
      });
      assert.equal(check.status, 'warn');
      assert.match(check.detail, /empty \/proc; Codex needs \/proc\/self\/exe/);
    });
  }

  it('fails a refused user namespace when Codex fills a role, with the AppArmor fix', async () => {
    const check = await sandboxCheck({
      config: config(null),
      settings: codex,
      env: { PATH: path.denied },
      platform: 'linux',
      exists: async () => false,
    });
    assert.equal(check.status, 'fail');
    assert.ok(check.detail.includes(UID_MAP));
    const profile = /install -m 0644 (\S+) \/etc\/apparmor\.d\/bwrap/.exec(
      check.detail
    )?.[1];
    assert.equal(profile, join(ROOT, 'deploy/apparmor/bwrap'));
    assert.match(check.detail, /apparmor_parser -r \/etc\/apparmor\.d\/bwrap/);
    const manifest = await readText('package.json');
    assert.ok(
      JSON.parse(manifest).files.includes('deploy/apparmor/bwrap'),
      'the release package contains the profile'
    );
    const unused = await sandboxCheck({
      config: config(null),
      settings: claude,
      env: { PATH: path.denied },
      platform: 'linux',
    });
    assert.equal(unused.status, 'warn');
  });

  it('sends a container to the guide for its host instead of printing commands', async () => {
    const check = await sandboxCheck({
      config: config(null),
      settings: codex,
      env: { PATH: path.denied },
      platform: 'linux',
      exists: async file => file === '/.dockerenv',
    });
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /docs\/deployment\/docker\.md#review-isolation/);
    assert.doesNotMatch(check.detail, /apparmor/);
  });

  it('gives the exit code of a bwrap that fails silently, without the AppArmor hint', async () => {
    const check = await sandboxCheck({
      config: config(null),
      settings: null,
      env: { PATH: path.odd },
      platform: 'linux',
    });
    assert.equal(check.status, 'warn');
    assert.match(check.detail, /exit code 3/);
    assert.doesNotMatch(check.detail, /apparmor/);
  });

  it('warns about a missing bwrap even without Codex for parent reviews', async () => {
    const used = await sandboxCheck({
      config: config(null),
      settings: codex,
      env: { PATH: path.none },
      platform: 'linux',
    });
    assert.equal(used.status, 'warn');
    assert.match(used.detail, /install bubblewrap/);
    const unused = await sandboxCheck({
      config: config(null),
      settings: claude,
      env: { PATH: path.none },
      platform: 'linux',
    });
    assert.equal(unused.status, 'warn');
  });

  it('asks the agent launcher when jobs run as the agent user', async t => {
    const socket = socketPath(temp.dir, 'denied.sock');
    const server = await fakeLauncher(socket, {
      pid: 4242,
      startTime: null,
      uid: 1002,
      sandbox: { code: 1, errorCode: null, stderr: UID_MAP },
    });
    t.after(() => server.close());
    const check = await sandboxCheck({
      config: config('vespiary-agent', socket),
      settings: codex,
      env: { PATH: path.ok },
      platform: 'linux',
    });
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /the agent user \(vespiary-agent\)/);
    assert.ok(check.detail.includes(UID_MAP));
  });

  it('warns when the agent launcher cannot run the probe', async t => {
    const socket = socketPath(temp.dir, 'old.sock');
    const server = await fakeLauncher(socket, {
      pid: 4242,
      startTime: null,
      uid: 1002,
    });
    t.after(() => server.close());
    const old = await sandboxCheck({
      config: config('vespiary-agent', socket),
      settings: codex,
      env: {},
      platform: 'linux',
    });
    assert.equal(old.status, 'warn');
    assert.match(old.detail, /did not run bwrap/);
    const away = await sandboxCheck({
      config: config('vespiary-agent', socketPath(temp.dir, 'missing.sock')),
      settings: codex,
      env: {},
      platform: 'linux',
    });
    assert.equal(away.status, 'warn');
    assert.match(away.detail, /agent launcher/);
  });
});
