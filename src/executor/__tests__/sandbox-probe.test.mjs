/** @import { Server } from 'net' */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import { socketPath } from '#test/socket.mjs';

import { requestAgent } from '../isolation.mjs';
import { attemptScratch } from '../review-scratch.mjs';
import { sandboxHint } from '../sandbox-hint.mjs';
import {
  EMPTY_REVIEW_PROC,
  probeReviewSandbox,
  probeSandbox,
  sandboxedCommand,
  PROC_SCRIPT,
} from '../sandbox-probe.mjs';
import {
  spawnLauncher,
  LAUNCHER_PATHNAME,
} from './fixtures/agent-launcher.mjs';

/**
 * A directory holding a fake `bwrap` that logs its arguments and runs `body`.
 * @param {string} dir
 * @param {string} body
 * @returns {Promise<string>}
 */
async function fakeBwrap(dir, body) {
  await mkdir(dir, { recursive: true });
  const bin = join(dir, 'bwrap');
  await writeFile(
    bin,
    `#!/bin/sh\necho "$@" > "${join(dir, 'args')}"\n${body}\n`
  );
  await chmod(bin, 0o755);
  return dir;
}

/**
 * The agent launcher as vespiary-agent.socket runs it, with `path` as PATH.
 * @param {string} socket
 * @param {string} path
 * @param {string} [home]
 * @returns {Promise<Server>}
 */
async function startLauncher(socket, path, home = tmpdir()) {
  const server = createServer(connection => {
    const child = spawnLauncher(
      connection,
      [LAUNCHER_PATHNAME, home],
      'inherit',
      { env: { PATH: path } }
    );
    child.once('spawn', () => connection.destroy());
  });
  server.listen(socket);
  await once(server, 'listening');
  return server;
}

describe('sandbox probe', () => {
  /** @type {string} */
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vsp-sandbox-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it('probes the namespace and mounts used by parent reviews', async () => {
    const bin = await fakeBwrap(join(dir, 'ok'), 'exit 0');
    const probe = await probeReviewSandbox({ PATH: bin });
    assert.deepEqual(probe, { code: 0, errorCode: null, stderr: '' });
    const args = await readFile(join(bin, 'args'), 'utf8');
    assert.equal(
      args.trim(),
      `--die-with-parent --unshare-user --unshare-pid --new-session --cap-drop ALL --ro-bind / / --dev /dev --proc /proc -- /bin/sh -c ${PROC_SCRIPT}`
    );
  });

  const failures = /** @type {const} */ ([
    [
      'denied proc mount',
      'bwrap: Cannot mount proc on /proc: Operation not permitted',
      0,
      null,
      null,
    ],
    [
      'denied private proc cover',
      'bwrap: Cannot mount tmpfs on /proc: Operation not permitted',
      0,
      /requires working bubblewrap isolation/,
      /apparmor_parser/,
    ],
    [
      'mismatched PID namespace',
      '/proc/self does not match the PID namespace',
      0,
      /fresh \/proc.*PID namespace/,
      /worker service permits a fresh \/proc/,
    ],
    [
      'denied UID map',
      'bwrap: setting up uid map: Permission denied',
      1,
      /requires working bubblewrap isolation/,
      /apparmor_parser/,
    ],
  ]);
  for (const [kind, message, userCode, requirement, hint] of failures) {
    it(`separates Codex health from review isolation for ${kind}`, async t => {
      const bin = await fakeBwrap(
        join(dir, kind),
        `
if [ "${userCode}" -ne 0 ]; then echo '${message}' >&2; exit 1; fi
case "$*" in
  *"--proc /proc"*)
    echo '${kind === 'denied private proc cover' ? 'Cannot mount proc on /proc' : message}' >&2
    exit 1 ;;
  *"--unshare-pid"*"--tmpfs /proc --remount-ro /proc"*)
    ${kind === 'denied private proc cover' ? `echo '${message}' >&2; exit 1` : 'exit 0'} ;;
  *"--unshare-user"*"/bin/true") exit 0 ;;
  *) exit 2 ;;
esac`
      );
      const env = { PATH: bin };
      const sandbox = await probeSandbox(env);
      assert.equal(sandbox.code, userCode);
      const probe = await probeReviewSandbox(env);
      assert.equal(probe.code, requirement ? 1 : 0);
      assert.equal(probe.stderr, requirement ? message : EMPTY_REVIEW_PROC);
      if (hint) {
        assert.match(sandboxHint(probe.stderr, false) ?? '', hint);
      }
      const socket = socketPath(
        dir,
        `case-${failures.findIndex(entry => entry[0] === kind)}`
      );
      const server = await startLauncher(socket, bin);
      t.after(() => server.close());
      const launcherCodex = await requestAgent(socket, { op: 'sandbox' });
      const launcherReview = await requestAgent(socket, {
        op: 'reviewSandbox',
      });
      assert.deepEqual(launcherCodex.sandbox, sandbox);
      assert.deepEqual(launcherReview.sandbox, probe);
      const boxed = sandboxedCommand([dir], { command: 'git', args: [] }, env);
      if (requirement) {
        await assert.rejects(boxed, requirement);
      } else {
        const { args } = await boxed;
        assert.ok(args.includes('--unshare-pid'));
        assert.ok(args.includes('--new-session'));
        assert.ok(!args.includes('--proc'));
        const cover = args.indexOf('--tmpfs');
        assert.deepEqual(args.slice(cover, cover + 4), [
          '--tmpfs',
          '/proc',
          '--remount-ro',
          '/proc',
        ]);
      }
    });
  }

  it('starts packaged Codex with a denied procfs mount', async t => {
    const codex = process.env.VESPIARY_TEST_CODEX;
    if (!codex) {
      return t.skip(
        'set VESPIARY_TEST_CODEX to the packaged Codex launcher on a worker that denies fresh procfs'
      );
    }
    const works = await reviewSandbox(t);
    if (!works) {
      return;
    }
    assert.ok(
      isAbsolute(codex),
      'use an absolute path to the packaged Codex launcher'
    );
    const home = join(dir, 'codex-home');
    await mkdir(home);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
    };
    const server = createHttpServer((_request, response) => {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: 'end of startup test' } })
      );
    });
    t.after(() => server.close());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const args = [
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture.name="Fixture"',
      '-c',
      `model_providers.fixture.base_url="http://127.0.0.1:${address.port}/v1"`,
      '-c',
      'model_providers.fixture.wire_api="responses"',
      '-c',
      'model_providers.fixture.request_max_retries=0',
      '-c',
      'model_providers.fixture.stream_max_retries=0',
      'exec',
      '--sandbox',
      'danger-full-access',
      '--json',
      '--skip-git-repo-check',
      'startup smoke test',
    ];
    const boxed = await sandboxedCommand([dir], { command: codex, args }, env, {
      tempRoot: dir,
    });
    assert.ok(
      !boxed.args.includes('--proc'),
      'this smoke test needs a worker that denies fresh procfs'
    );
    await t.test('Node reports its own executable', async () => {
      const node = await runCommand(
        boxed.command,
        [
          ...boxed.args.slice(0, -1 - args.length),
          process.execPath,
          '-p',
          'JSON.stringify([require("node:fs").readlinkSync("/proc/self/exe"), process.execPath])',
        ],
        { cwd: dir, env, timeoutMs: 20_000 }
      );
      assert.equal(node.code, 0, node.stderr);
      assert.deepEqual(JSON.parse(node.stdout), [
        process.execPath,
        process.execPath,
      ]);
    });
    await t.test('Codex reports thread.started', async () => {
      const result = await runCommand(boxed.command, boxed.args, {
        cwd: dir,
        env,
        input: '',
        timeoutMs: 20_000,
      });
      assert.match(result.stdout, /"type":"thread\.started"/, result.stderr);
    });
  });

  it('reports a missing bwrap', async () => {
    const probe = await probeSandbox({ PATH: join(dir, 'empty') });
    assert.equal(probe.errorCode, 'ENOENT');
    assert.equal(probe.code, null);
  });

  it('recovers only the abandoned attempt through the agent launcher', async t => {
    const socket = socketPath(dir, 'recover.sock');
    const server = await startLauncher(socket, dir, dir);
    t.after(() => server.close());
    const jobId = 'j_recover';
    const { scratch } = createPaths(dir).job(jobId);
    const stale = attemptScratch(scratch, 'old');
    const live = attemptScratch(scratch, 'new');
    await mkdir(stale, { recursive: true, mode: 0o700 });
    await mkdir(live, { recursive: true, mode: 0o700 });
    await requestAgent(socket, { op: 'clearReviews', jobId, attempt: 'old' });
    const removed = await pathExists(stale);
    const kept = await pathExists(live);
    assert.equal(removed, false);
    assert.equal(kept, true);
  });

  it('runs bwrap in the agent launcher and replies with how it went', async t => {
    const bin = await fakeBwrap(
      join(dir, 'denied'),
      "echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1"
    );
    const socket = socketPath(dir, 'launch.sock');
    const server = await startLauncher(socket, bin);
    t.after(() => server.close());
    const reply = await requestAgent(socket, { op: 'sandbox' });
    assert.equal(reply.uid, process.getuid?.() ?? null);
    assert.deepEqual(reply.sandbox, {
      code: 1,
      errorCode: null,
      stderr: 'bwrap: setting up uid map: Permission denied',
    });
    const probe = await requestAgent(socket, { op: 'probe' });
    assert.equal(probe.sandbox, undefined, 'a plain probe runs no bwrap');
  });
});
